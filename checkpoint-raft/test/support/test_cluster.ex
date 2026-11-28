defmodule LevantarVuelo.TestCluster do
  @moduledoc """
  Levanta un cluster de verdad para los tests multi-nodo, con `:peer` (OTP 25+).

  Cada peer es otra VM de Erlang en esta máquina con la aplicación entera:
  grupos Raft, alertas y avisos, con la config de producción (factor 3). El
  test maneja cada peer por su entrada/salida estándar (`connection:
  :standard_io`), no por distribución: así el nodo que corre los tests no se
  suma al cluster.

  Los nodos de contingencia se llaman `contingencia...@127.0.0.1` (ver
  `LevantarVuelo.Site`).
  """

  @doc """
  Levanta `count` nodos de la región principal y `dr` de contingencia,
  conectados entre sí. Devuelve `{principales, contingencia}`, cada uno una
  lista de `{peer, nodo}`.
  """
  def start(count, opts \\ []) do
    suffix = System.unique_integer([:positive])
    main = for i <- 1..count, do: start_peer(:"lv#{i}_#{suffix}")
    dr = for i <- 1..Keyword.get(opts, :dr, 0)//1, do: start_peer(:"contingencia#{i}_#{suffix}")
    peers = main ++ dr
    nodes = Enum.map(peers, fn {_peer, node} -> node end)

    # Primero la aplicación y después la conexión, como en Kubernetes con libcluster
    for {peer, _} <- peers, do: start_app(peer)
    for {peer, _} <- peers, node <- nodes, do: call(peer, Node, :connect, [node])

    {main, dr}
  end

  @doc "Suma un nodo principal nuevo al cluster de `peers`, como un pod que arranca. Devuelve {peer, nodo}."
  def join(peers) do
    {peer, node} = start_peer(:"lv_nuevo_#{System.unique_integer([:positive])}")
    start_app(peer)
    for {_, other} <- peers, do: call(peer, Node, :connect, [other])
    {peer, node}
  end

  @doc "Ejecuta `module.function(args)` dentro del peer."
  def call(peer, module, function, args, timeout \\ 15_000) do
    :peer.call(peer, module, function, args, timeout)
  end

  @doc "Apaga el peer de golpe, como si se cayera el nodo. Si ya estaba apagado, no hace nada."
  def stop(peer) do
    :peer.stop(peer)
  catch
    :exit, _already_stopped -> :ok
  end

  defp start_peer(name) do
    {:ok, peer, node} =
      :peer.start(%{
        name: name,
        host: ~c"127.0.0.1",
        longnames: true,
        connection: :standard_io,
        # logger_level: sin los avisos de arranque de la VM (en Windows, uno por
        # cada línea rara del archivo hosts)
        args: [~c"-setcookie", ~c"levantar_test", ~c"-kernel", ~c"logger_level", ~c"warning" | code_paths()]
      })

    {peer, node}
  end

  # El peer usa el mismo código compilado que este nodo (deps incluidas)
  defp code_paths, do: Enum.flat_map(:code.get_path(), &[~c"-pa", &1])

  defp start_app(peer) do
    env = [
      replication: [factor: 3, timeout: 2_000],
      cluster_topologies: [],
      clock_skew_ms: 0
    ]

    for {key, value} <- env, do: call(peer, Application, :put_env, [:levantar_vuelo, key, value])

    # Cada peer guarda su log de Raft en el directorio de esta corrida (ra le
    # agrega una carpeta por nodo). test_helper.exs lo borra en la próxima.
    data_dir = :ra |> Application.fetch_env!(:data_dir) |> to_string() |> Path.join("peers")
    call(peer, Application, :put_env, [:ra, :data_dir, String.to_charlist(data_dir)])

    call(peer, Application, :put_env, [:logger, :level, :warning])
    # Puerto 0: Bandit elige uno libre (todos los peers corren en la misma máquina)
    call(peer, System, :put_env, ["PORT", "0"])
    {:ok, _} = call(peer, Application, :ensure_all_started, [:levantar_vuelo])
  end

  defmodule LabListener do
    @moduledoc """
    Corre dentro de un peer: escucha los eventos del laboratorio de TODO el
    cluster (`Lab.Events`) y los guarda para que el test los consulte.
    """

    def start do
      parent = self()

      pid =
        spawn(fn ->
          LevantarVuelo.Lab.Events.subscribe()
          send(parent, :subscribed)
          loop([])
        end)

      receive do
        :subscribed -> Process.register(pid, :lab_listener)
      end

      :ok
    end

    def received do
      send(:lab_listener, {:get, self()})

      receive do
        {:events, events} -> events
      end
    end

    defp loop(events) do
      receive do
        {:lab_event, event} -> loop([event | events])
        {:get, from} ->
          send(from, {:events, Enum.reverse(events)})
          loop(events)
      end
    end
  end

  defmodule Listener do
    @moduledoc """
    Corre dentro de un peer: se suscribe a los avisos de un usuario y los
    guarda, para que el test los consulte después con `received/1`.
    """

    def start(user_id) do
      parent = self()

      pid =
        spawn(fn ->
          LevantarVuelo.Notifier.subscribe(user_id)
          send(parent, :subscribed)
          loop([])
        end)

      receive do
        :subscribed -> Process.register(pid, name(user_id))
      end

      :ok
    end

    def received(user_id) do
      send(name(user_id), {:get, self()})

      receive do
        {:events, events} -> events
      end
    end

    defp loop(events) do
      receive do
        {:notification, event} -> loop([event | events])
        {:get, from} ->
          send(from, {:events, Enum.reverse(events)})
          loop(events)
      end
    end

    defp name(user_id), do: :"listener_#{user_id}"
  end
end

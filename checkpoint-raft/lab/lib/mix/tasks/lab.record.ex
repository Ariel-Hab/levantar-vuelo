defmodule Mix.Tasks.Lab.Record do
  @shortdoc "Graba lo que el lab manda a los dashboards, para reproducirlo después"

  @moduledoc """
  Se conecta al `/api/events` del lab que está corriendo y guarda todo lo que
  llega durante N segundos en `test/fixtures/sesiones/<nombre>.json` (ver
  `Lab.Recording`).

      mix lab.record 120                  # sesion-<hora>.json
      mix lab.record 90 muere-el-lider    # muere-el-lider.json

  Usa `LAB_PORT` (4280 por defecto). No arranca el lab: lo necesita corriendo
  en otra terminal (`mix run --no-halt`). Descarta los eventos viejos que el
  lab reenvía al conectarse, para que la sesión empiece cuando empieza la
  grabación.
  """
  use Mix.Task

  alias Lab.{Recording, SSEParser}

  @impl true
  def run(args) do
    {seconds, name} = parse_args(args)
    Mix.Task.run("compile")
    {:ok, _} = Application.ensure_all_started(:req)

    url = "http://127.0.0.1:#{System.get_env("LAB_PORT", "4280")}/api/events"
    started_at = System.os_time(:millisecond)
    parent = self()

    task =
      Task.async(fn ->
        Process.put(:buffer, "")

        Req.get(url,
          retry: false,
          receive_timeout: 30_000,
          into: fn {:data, chunk}, acc ->
            {events, rest} = SSEParser.parse(Process.get(:buffer) <> chunk)
            Process.put(:buffer, rest)
            Enum.each(events, &send(parent, {:frame, Recording.frame(&1)}))
            {:cont, acc}
          end
        )
      end)

    Mix.shell().info("Grabando #{seconds} s de #{url}…")
    frames = collect(started_at, started_at + seconds * 1_000, [])
    Task.shutdown(task, :brutal_kill)

    if frames == [] do
      Mix.raise("No llegó nada. ¿Está corriendo el lab (mix run --no-halt)?")
    end

    path = Recording.write!(name, Enum.reverse(frames), %{seconds: seconds, infra: infra(frames)})
    Mix.shell().info("#{length(frames)} frames en #{path}")
  end

  defp collect(started_at, until, acc) do
    left = until - System.os_time(:millisecond)

    if left <= 0 do
      acc
    else
      receive do
        {:frame, %{lab_at: at} = frame} when is_integer(at) and at >= started_at -> collect(started_at, until, [frame | acc])
        {:frame, _old_or_nil} -> collect(started_at, until, acc)
      after
        left -> acc
      end
    end
  end

  defp infra(frames) do
    Enum.find_value(frames, fn
      %{kind: "state", data: %{"infra" => infra}} -> infra
      _ -> nil
    end)
  end

  defp parse_args([seconds]), do: parse_args([seconds, "sesion-#{System.os_time(:second)}"])

  defp parse_args([seconds, name]) do
    name = if String.ends_with?(name, ".json"), do: name, else: name <> ".json"

    case Integer.parse(seconds) do
      {s, ""} when s > 0 ->
        if Recording.valid_name?(name), do: {s, name}, else: Mix.raise("Nombre: minúsculas, números y guiones")

      _ ->
        Mix.raise("Uso: mix lab.record <segundos> [nombre]")
    end
  end

  defp parse_args(_), do: Mix.raise("Uso: mix lab.record <segundos> [nombre]")
end

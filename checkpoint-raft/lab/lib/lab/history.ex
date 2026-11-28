defmodule Lab.History do
  @moduledoc """
  Lo que el generador de carga sabe que pasó, para verificar después (fase 4)
  que el cluster no lo perdió ni lo inventó:

    * **confirmadas:** compras de asientos que respondieron 200. Tienen que
      estar todas en el cluster, con los mismos asientos, aunque en el medio se
      haya caído un líder.
    * **inciertas:** compras que dieron timeout o 503. Pueden haberse aplicado o
      no (Raft pudo confirmarlas después): el verificador no puede exigir
      ninguna de las dos cosas. Es lo que Jepsen llama operaciones `info`.

  Vive en tablas ETS públicas: escriben las tareas del generador de carga.
  """
  use GenServer

  @confirmed :lab_confirmed
  @uncertain :lab_uncertain

  def start_link(_opts), do: GenServer.start_link(__MODULE__, nil, name: __MODULE__)

  def confirmed(flight, rid, seats),
    do: :ets.insert(@confirmed, {{flight, rid}, seats, System.os_time(:millisecond)})

  def uncertain(flight, rid), do: :ets.insert(@uncertain, {{flight, rid}, System.os_time(:millisecond)})

  def clear do
    :ets.delete_all_objects(@confirmed)
    :ets.delete_all_objects(@uncertain)
    :ok
  end

  @doc "Las compras confirmadas: [%{flight, reservation, seats, at}]."
  def confirmed_list do
    for {{flight, rid}, seats, at} <- :ets.tab2list(@confirmed),
        do: %{flight: flight, reservation: rid, seats: seats, at: at}
  end

  @doc "Por vuelo: cuántas compras confirmadas, cuántos asientos de cada tipo y cuántas inciertas."
  def summary do
    uncertain = Enum.frequencies_by(:ets.tab2list(@uncertain), fn {{flight, _}, _} -> flight end)

    confirmed =
      :ets.tab2list(@confirmed)
      |> Enum.group_by(fn {{flight, _}, _, _} -> flight end)
      |> Map.new(fn {flight, rows} ->
        seats = rows |> Enum.flat_map(fn {_, seats, _} -> seats end) |> Enum.frequencies()
        {flight, %{purchases: length(rows), seats: seats}}
      end)

    for flight <- Enum.uniq(Map.keys(confirmed) ++ Map.keys(uncertain)), into: %{} do
      {flight,
       Map.merge(%{purchases: 0, seats: %{}}, Map.get(confirmed, flight, %{}))
       |> Map.put(:uncertain, Map.get(uncertain, flight, 0))}
    end
  end

  @impl true
  def init(nil) do
    :ets.new(@confirmed, [:set, :public, :named_table, write_concurrency: true])
    :ets.new(@uncertain, [:set, :public, :named_table, write_concurrency: true])
    {:ok, nil}
  end
end

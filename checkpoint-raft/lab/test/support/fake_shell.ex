defmodule Lab.FakeShell do
  @moduledoc """
  Doble de `Lab.Shell` para los tests: no ejecuta nada. Anota cada comando y
  contesta con lo que el test programó con `respond/1` (una función que recibe
  `cmd` y `args` y devuelve la respuesta, o nil para dejar pasar a la siguiente).
  Sin respuesta programada, contesta `{:ok, ""}`.
  """
  @behaviour Lab.Shell

  def start do
    case Agent.start(fn -> %{calls: [], responders: []} end, name: __MODULE__) do
      {:ok, _} -> :ok
      {:error, {:already_started, _}} -> Agent.update(__MODULE__, fn _ -> %{calls: [], responders: []} end)
    end
  end

  def respond(fun), do: Agent.update(__MODULE__, &%{&1 | responders: &1.responders ++ [fun]})

  def calls, do: Agent.get(__MODULE__, &Enum.reverse(&1.calls))

  @impl true
  def run(cmd, args, _opts) do
    Agent.get_and_update(__MODULE__, fn st ->
      response = Enum.find_value(st.responders, & &1.(cmd, args)) || {:ok, ""}
      {response, %{st | calls: [{cmd, args} | st.calls]}}
    end)
  end
end

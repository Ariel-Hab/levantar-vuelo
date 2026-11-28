defmodule Lab.Shell do
  @moduledoc """
  Ejecuta comandos del sistema (`kubectl`, `docker`). Siempre con el comando y
  sus argumentos por separado, nunca armando un string para una shell: así
  ningún parámetro que llegue por la API puede inyectar otro comando.

  En los tests se reemplaza por un doble (`config :lab, :shell`).
  """

  @callback run(cmd :: String.t(), args :: [String.t()], opts :: keyword()) ::
              {:ok, String.t()} | {:error, {term(), String.t()}}

  @doc """
  Devuelve `{:ok, salida}` si el comando terminó con código 0, o
  `{:error, {código, salida}}`. Opciones: `:timeout` (ms, 30 s por defecto) y `:cd`.
  """
  def run(cmd, args, opts \\ []), do: impl().run(cmd, args, opts)

  defp impl, do: Application.get_env(:lab, :shell, Lab.Shell.System)
end

defmodule Lab.Shell.System do
  @moduledoc false
  @behaviour Lab.Shell

  require Logger

  @impl true
  def run(cmd, args, opts) do
    timeout = Keyword.get(opts, :timeout, 30_000)
    cmd_opts = [stderr_to_stdout: true] ++ if(dir = opts[:cd], do: [cd: dir], else: [])
    Logger.info("$ #{cmd} #{Enum.join(args, " ")}")

    if System.find_executable(cmd) do
      # async_nolink: si el comando revienta, no se lleva puesto al que llamó
      task = Task.Supervisor.async_nolink(Lab.TaskSup, fn -> System.cmd(cmd, args, cmd_opts) end)

      case Task.yield(task, timeout) || Task.shutdown(task, :brutal_kill) do
        {:ok, {out, 0}} -> {:ok, out}
        {:ok, {out, code}} -> {:error, {code, out}}
        nil -> {:error, {:timeout, "#{cmd} no terminó en #{timeout} ms"}}
        {:exit, reason} -> {:error, {:exit, inspect(reason)}}
      end
    else
      {:error, {:not_found, "no se encontró #{cmd} en el PATH"}}
    end
  end
end

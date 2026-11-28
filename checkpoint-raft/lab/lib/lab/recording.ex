defmodule Lab.Recording do
  @moduledoc """
  Sesiones grabadas: lo que el lab mandó por `/api/events` durante un rato,
  guardado en un archivo para desarrollar y probar el dashboard sin levantar
  el cluster.

  Las graba `mix lab.record` en `test/fixtures/sesiones/<nombre>.json`, y el
  dashboard las reproduce con `/?replay=<nombre>` (las pide a
  `GET /fixtures/:name`). Las pruebas del modelo (`node --test test/js/`) leen
  los mismos archivos.

  Formato:

      {"recorded_at": 1795000000000, "infra": "kind", "seconds": 120,
       "frames": [{"kind": "state", "lab_at": …, "lab_seq": …, "data": {…}},
                  {"kind": "event", "lab_at": …, "lab_seq": …, "data": {…}}]}
  """

  @doc "La carpeta de las sesiones (relativa a lab/, donde corre)."
  def dir, do: Application.get_env(:lab, :fixtures_dir, Path.expand("test/fixtures/sesiones"))

  @doc "Un nombre de archivo aceptable: minúsculas, números y guiones, `.json`."
  def valid_name?(name), do: is_binary(name) and Regex.match?(~r/^[a-z0-9-]+\.json$/, name)

  @doc "Un evento del stream SSE del lab (ver `Lab.SSEParser`) como frame, o nil."
  def frame(%{event: type, data: data}) do
    case Jason.decode(data) do
      {:ok, %{} = map} ->
        %{
          kind: if(type == "state", do: "state", else: "event"),
          lab_at: map["lab_at"],
          lab_seq: map["lab_seq"],
          data: map
        }

      _ ->
        nil
    end
  end

  @doc "Escribe la sesión y devuelve la ruta."
  def write!(name, frames, meta) do
    true = valid_name?(name)
    File.mkdir_p!(dir())
    path = Path.join(dir(), name)
    body = Map.merge(%{recorded_at: System.os_time(:millisecond), frames: frames}, meta)
    File.write!(path, Jason.encode!(body))
    path
  end
end

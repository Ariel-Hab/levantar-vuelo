# Cada corrida usa su propio directorio para los logs de Raft (config/config.exs).
# Se borran los de corridas anteriores.
current = :ra |> Application.fetch_env!(:data_dir) |> to_string()

for dir <- Path.wildcard(Path.join(Path.dirname(current), "*")), dir != current do
  File.rm_rf(dir)
end

ExUnit.start()

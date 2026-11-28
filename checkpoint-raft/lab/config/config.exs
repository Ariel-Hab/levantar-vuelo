import Config

# En los tests no se arranca nada que hable con el cluster (ver Lab.Application)
# y los comandos de sistema pasan por un doble (test/support).
if config_env() == :test do
  config :lab, start_workers: false, port: 0
  config :logger, level: :warning
end

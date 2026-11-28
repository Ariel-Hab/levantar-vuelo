FROM elixir:1.20-otp-29-slim

WORKDIR /app

# La imagen slim no trae certificados SSL — los necesita mix para descargar deps.
# iptables: para que el laboratorio le pueda cortar la red al contenedor de
# contingencia en docker compose (simular que se cortó el enlace entre países).
# Solo funciona en un contenedor con la capacidad NET_ADMIN (ver docker-compose.yml).
RUN apt-get update && apt-get install -y ca-certificates iptables && rm -rf /var/lib/apt/lists/*

# Instala hex y rebar (gestores de paquetes de Elixir)
RUN mix local.hex --force && mix local.rebar --force

# Copia las dependencias primero para aprovechar el cache de Docker:
# si solo cambia el código fuente, no vuelve a bajar las deps
COPY mix.exs mix.lock ./
RUN mix deps.get --only prod

# Copia el resto del código y compila
COPY lib ./lib
COPY config ./config
RUN MIX_ENV=prod mix compile

# El entrypoint arma el nombre del nodo con la IP del contenedor (ver el archivo)
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

EXPOSE 4000

ENTRYPOINT ["/entrypoint.sh"]

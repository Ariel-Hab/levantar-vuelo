#!/bin/sh
set -e

# Cada contenedor tiene una IP distinta y recién se conoce al arrancar.
# libcluster (DNSPoll) arma los nombres de nodo como "levantar@<ip>", así que el
# nodo tiene que llamarse exactamente así para que los demás lo encuentren.
#
# En Kubernetes la IP del pod llega en POD_IP (el Deployment la pide con la
# "downward API", ver k8s/app/4-deployment.yaml). En Docker no está y se lee
# de hostname -i.
IP=${POD_IP:-$(hostname -i | awk '{print $1}')}

# El sitio de contingencia se llama "contingencia@<IP>" (NODE_BASENAME en
# k8s/app/6-contingencia.yaml): por el nombre, la app sabe que ese nodo no
# vota en los grupos Raft (ver LevantarVuelo.Site).
BASENAME=${NODE_BASENAME:-levantar}

# --name: nombre largo de nodo (necesario cuando se usa una IP).
# --cookie: contraseña compartida. Dos nodos solo se conectan si tienen la misma.
exec elixir --name "${BASENAME}@${IP}" --cookie "${RELEASE_COOKIE:?falta RELEASE_COOKIE}" -S mix run --no-halt

#!/bin/sh
# Borra el cluster de kind entero: los 5 contenedores que hacen de nodos y
# todo lo que corría adentro. Para volver a empezar: sh k8s/up.sh
#
# Si solo querés sacar la aplicación y dejar el cluster:
#   kubectl delete -f k8s/app/
kind delete cluster --name levantar-vuelo-raft

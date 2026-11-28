#!/bin/sh
# Levanta levantar-vuelo en un cluster local de kind. Se puede volver a correr
# después de cambiar el código: reconstruye la imagen y reemplaza los pods.
#
# Uso, desde la raíz del proyecto (en Windows, desde Git Bash):
#
#   sh k8s/up.sh
#
# Si tu red necesita los extra_hosts de docker-compose.override.yml para bajar
# las dependencias, pasáselos a docker build:
#
#   BUILD_FLAGS="--add-host repo.hex.pm:151.101.193.91 --add-host builds.hex.pm:151.101.193.91" sh k8s/up.sh
#
# Cada paso se puede correr a mano: son los comandos que aparecen abajo.
set -e

CLUSTER=levantar-vuelo-raft
IMAGE=levantar-vuelo-raft:dev

paso() { printf '\n==> %s\n' "$1"; }

command -v kind >/dev/null || { echo "Falta kind: winget install Kubernetes.kind (y abrí otra terminal)"; exit 1; }

paso "1/5 Cluster (kind create cluster), si no existe"
if kind get clusters 2>/dev/null | grep -qx "$CLUSTER"; then
  echo "Ya existe el cluster $CLUSTER"
else
  kind create cluster --config k8s/kind.yaml
fi
# kubectl puede hablar con varios clusters: cada uno es un "contexto". kind
# crea el contexto kind-<nombre>; nos aseguramos de que kubectl use ese.
kubectl config use-context "kind-$CLUSTER"

paso "2/5 Imagen (docker build)"
docker build ${BUILD_FLAGS:-} -t "$IMAGE" .

paso "3/5 Copiar la imagen a los nodos (kind load)"
# Los nodos de kind son contenedores con su propio runtime: no ven las imágenes
# de tu Docker. Hay que copiárselas a cada uno.
kind load docker-image "$IMAGE" --name "$CLUSTER"

paso "4/5 Aplicar los manifiestos (kubectl apply)"
# apply es declarativo: le das el estado que querés y Kubernetes hace lo
# necesario para llegar ahí. Si nada cambió, no hace nada.
#
# El autoescalado (k8s/autoscale.sh) es opcional y no se aplica acá. Si lo
# prendiste, apagalo antes de volver a correr up.sh: el Deployment dice
# replicas: 3, y apply bajaría de golpe los pods que haya sumado el HPA.
if kubectl get deployment levantar-vuelo >/dev/null 2>&1; then
  kubectl apply -f k8s/app/
  # La imagen nueva se llama igual que la vieja, así que para Kubernetes el
  # Deployment no cambió. rollout restart reemplaza los pods de a uno (con la
  # estrategia del Deployment) y los nuevos arrancan con la imagen nueva.
  kubectl rollout restart deployment/levantar-vuelo deployment/levantar-vuelo-contingencia
else
  kubectl apply -f k8s/app/
fi

paso "5/5 Esperar a que los pods estén disponibles (kubectl rollout status)"
# Cada pod nuevo se declara listo recién cuando ningún vuelo espera una
# reparación (ver /ready en k8s/app/4-deployment.yaml): con muchos vuelos, cada
# paso tarda más. Con unos 50 vuelos, el reemplazo entero tarda un par de
# minutos. El límite alcanza aunque los 3 pods lleguen al tope de 3 min del
# pestillo (cada uno se declara listo igual, y lo deja en su log).
kubectl rollout status deployment/levantar-vuelo --timeout=12m
kubectl rollout status deployment/levantar-vuelo-contingencia --timeout=5m
# -o wide agrega la IP de cada pod y en qué nodo quedó
kubectl get pods -o wide

echo
echo "Listo. Región principal:      curl localhost:4180/health"
echo "      Sitio de contingencia: curl localhost:4181/health"
echo "Guía y experimentos: docs/kubernetes.md"

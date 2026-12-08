#!/usr/bin/env bash
# Deploy do Avante Mail para a VM nova (stack em Docker Compose, desde 08/12/2026).
# Uso: ./scripts/deploy.sh  (a partir da raiz do projeto)
#
# Antes, exporte o destino (fora do repositório, que é público):
#   export AVANTE_DEPLOY_SERVER=usuario@ip-da-vm
#
# Na VM nova o root não entra por ssh. O usuário do deploy só tem sudo para
# um comando, /usr/local/bin/avante-mail, mantido pela infra:
#   enviar  copia ~/avante-mail-envio/ para /root/avante-mail/
#   migrar  constrói a imagem e roda scripts/migrate-*.ts
#   up      docker compose up -d --build
#   logs    logs de um serviço
# compose.yaml e os .env ficam com a infra: o enviar não toca neles, então
# mudança nesses arquivos é pedida à infra, não feita por aqui.
set -euo pipefail

SERVER="${AVANTE_DEPLOY_SERVER:?defina AVANTE_DEPLOY_SERVER (ex.: export AVANTE_DEPLOY_SERVER=usuario@ip-da-vm)}"
ENVIO=avante-mail-envio
# Caminho completo: o secure_path do sudo não inclui /usr/local/bin.
CMD="sudo -n /usr/local/bin/avante-mail"

# As migrações rodam a cada deploy (são idempotentes). Sem o "migrar" no
# comando da infra, o app novo subiria sem as colunas que o código espera.
# SEM_MIGRACAO=1 pula a etapa, só para quando se sabe que o deploy não mexe
# no banco.
if ! ssh "$SERVER" "grep -q '^ *migrar)' /usr/local/bin/avante-mail"; then
  if [ "${SEM_MIGRACAO:-}" != "1" ]; then
    echo "✗ O comando avante-mail da VM ainda não tem 'migrar'. Peça à infra para incluir,"
    echo "  ou rode com SEM_MIGRACAO=1 se este deploy não tem migração nova."
    exit 1
  fi
  echo "! Sem etapa de migração (SEM_MIGRACAO=1)."
  MIGRAR=0
else
  MIGRAR=1
fi

echo "→ Enviando arquivos..."
# .env.local, .env e compose.yaml NÃO são enviados: os da VM são da infra.
# O exclude de uploads é ANCORADO (/uploads); sem a âncora o rsync também
# pularia app/uploads/ e app/api/uploads/ (rotas do código!).
# --delete: a pasta de envio espelha o fonte, removendo arquivos apagados no
# repositório (senão órfãos, ex.: rotas removidas, quebram o build).
rsync -az --delete --exclude node_modules --exclude .next --exclude .git \
  --exclude '.env*' --exclude compose.yaml --exclude /uploads \
  ./ "$SERVER:$ENVIO/"

echo "→ Copiando para a pasta do projeto..."
ssh "$SERVER" "$CMD enviar"

if [ "$MIGRAR" = "1" ]; then
  echo "→ Build da imagem e migrações..."
  ssh "$SERVER" "$CMD migrar"
fi

echo "→ Subida dos contêineres..."
ssh "$SERVER" "$CMD up"

echo "→ Verificando saúde do app..."
ssh "$SERVER" "for i in \$(seq 1 30); do
  if curl -sf -m 5 http://127.0.0.1:3000/api/health | grep -q '\"ok\":true'; then
    echo '  health OK'; exit 0
  fi
  sleep 2
done
echo '  FALHA: app não respondeu saudável em 60s'
$CMD logs app 30
exit 1"

echo "✓ Deploy concluído: https://campanhas.avantetools.com.br"

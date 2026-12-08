# Campanhas Avante: o que muda de servidor

Briefing para a infra. Levantado em 04/12/2026 a partir de `compose.yaml`,
`Dockerfile`, `scripts/deploy.sh` e de uma leitura do VPS atual no mesmo dia.

## 1. Resumo

- Sistema: Campanhas Avante (repositório `avante-mail`). Domínios
  `campanhas.avantetools.com.br` e `mail.avantetools.com.br`.
- No VPS atual é o projeto Docker Compose `avante-mail`, em
  `/root/avante-mail`. São 7 containers. Nenhum outro projeto do servidor é
  dependência dele, e ele não é dependência de nenhum outro.
- Sai junto: 2 volumes Docker, 1 pasta de uploads, 2 arquivos de ambiente,
  1 bloco do nginx do host, 1 cron de backup e 2 registros de DNS.

## 2. Containers

Todos vêm de uma única imagem, `avante-mail:latest`, construída no próprio
servidor pelo `Dockerfile` (base `node:22-slim` com `ffmpeg`). Não existe
registry: o deploy manda o código por rsync e roda `docker compose build`.

| Container | Imagem | Comando | Porta | Função |
|---|---|---|---|---|
| avante-mail-app-1 | avante-mail:latest | `npm run start` (Next.js 15) | 127.0.0.1:3000 | Telas e API; é para onde o nginx aponta |
| avante-mail-worker-1 | avante-mail:latest | `npx tsx worker/email-worker.ts` | nenhuma | Envio de e-mail pelo SES (fila `email-sends`) |
| avante-mail-whatsapp-worker-1 | avante-mail:latest | `npx tsx worker/whatsapp-worker.ts` | nenhuma | Envio de WhatsApp pela Cloud API da Meta |
| avante-mail-sms-worker-1 | avante-mail:latest | `npx tsx worker/sms-worker.ts` | nenhuma | Envio de SMS pela Twilio; ocioso se o canal estiver desligado |
| avante-mail-automation-worker-1 | avante-mail:latest | `npx tsx worker/automation-worker.ts` | nenhuma | Automações e sincronização com o CRM (NRG Hub) a cada ciclo |
| avante-mail-db-1 | postgres:18 | padrão | 127.0.0.1:5432 | Banco `avante_mail`, usuário `avante` |
| avante-mail-redis-1 | redis:7-alpine | `redis-server --requirepass … --appendonly yes --maxmemory-policy noeviction` | 127.0.0.1:6379 | Filas (BullMQ) |

As portas são publicadas só em `127.0.0.1`. O nginx do host faz o proxy da
3000; a 5432 serve ao backup e às migrações; nada fica exposto.

## 3. Dados e arquivos que precisam ser copiados

| O quê | Onde está hoje | Como levar |
|---|---|---|
| Banco Postgres | volume `avante-mail_pgdata` (montado em `/var/lib/postgresql`) | `pg_dump` no atual e `pg_restore` no novo (mesma versão 18; copiar o volume com o container parado também serve) |
| Fila Redis | volume `avante-mail_redisdata` (AOF) | Guarda campanhas agendadas e esperas das automações. Copiar o volume com o Redis parado, ou cortar num momento sem campanha agendada |
| Uploads | `/root/avante-mail-uploads` (bind mount em `/data/uploads`) | `rsync -a`. Imagens dos e-mails, vídeos de cabeçalho de WhatsApp (até 16 MB) e PDFs. Manter o mesmo caminho ou ajustar o `volumes:` do serviço `app` |
| Segredos do compose | `/root/avante-mail/.env` (`POSTGRES_PASSWORD`, `REDIS_PASSWORD`) | Copiar por canal seguro (scp entre servidores). Fora do git e fora do rsync do deploy |
| Ambiente do app | `/root/avante-mail/.env.local` | Idem. Tem SES, Meta, Twilio, NRG Hub, `JWT_SECRET`, `TRACK_SECRET`, `WEBHOOK_SAIDA_*`, `SITE_TRACK_ORIGINS`, `NEXT_PUBLIC_BASE_URL`. Nunca por chat ou e-mail |
| Código | `/root/avante-mail` | Não precisa copiar: o `deploy.sh` manda do Mac do Fernando |

Variáveis que o código lê (todas vêm do `.env.local`, exceto as duas URLs que
o compose sobrescreve): `CRM_FUNIS`, `DATABASE_URL`, `FFMPEG_PATH`,
`FFPROBE_PATH`, `JWT_SECRET`, `NEXT_PUBLIC_BASE_URL`, `NRG_HUB_API_TOKEN`,
`NRG_HUB_URL`, `PIPEDRIVE_*` (desligado), `REDIS_URL`, `SES_*`,
`SITE_TRACK_ORIGINS`, `SMS_PRICE_PER_SEGMENT_USD`, `TRACK_SECRET`,
`TWILIO_*`, `UPLOADS_DIR`, `USD_BRL_RATE`, `WEBHOOK_SAIDA_HOSTS`,
`WEBHOOK_SAIDA_SECRET`, `WHATSAPP_*`.

## 4. O que fica no host, fora do Docker

- **nginx** (systemd) com TLS do Let's Encrypt (certbot). Um bloco `server`
  para `mail.avantetools.com.br campanhas.avantetools.com.br` com
  `proxy_pass http://127.0.0.1:3000` em cerca de 9 `location` e
  `client_max_body_size 20m` (o upload do vídeo de WhatsApp tem 16 MB).
  Copiar o bloco inteiro de `/etc/nginx/sites-enabled/` do host atual.
  Certificado: emitir no novo host depois do DNS, ou copiar `/etc/letsencrypt`.
- **DNS**: registros A de `campanhas.avantetools.com.br` e
  `mail.avantetools.com.br` para o IP novo. Baixar o TTL antes da janela.
- **Cron de backup**: há um `pg_dump` na 5432 do host (ver `crontab -l` do
  root no host atual). Levar junto com o destino dos dumps.
- **Acesso de deploy**: chave ssh do Mac do Fernando autorizada no novo host
  (root, ou usuário no grupo `docker`), `rsync` instalado, Docker Engine e
  Compose v2. O Fernando troca `AVANTE_DEPLOY_SERVER` no Mac.
- **Monitor de uptime**: GitHub Actions (repositório `avante-mail-uptime`)
  chama `https://campanhas.avantetools.com.br/api/health`. Segue o DNS, nada
  a mudar.

## 5. Rede: o que entra e o que sai

Entrada, sempre pela 443 do nginx e por domínio (segue o DNS):

- Meta (WhatsApp Cloud API): `/api/webhooks/whatsapp` (mensagens, status,
  aprovação de modelos).
- AWS SNS (devoluções e reclamações do SES): `/api/webhooks/ses`.
- Twilio: `/api/webhooks/twilio/status` e `/api/webhooks/twilio/inbound`.
- NRG Hub (webhook de saída do CRM): `/api/webhooks/entrada/<slug>`.
- Site `avantejuntos.com.br`: carrega `/api/track/site.js` e envia visitas a
  `/api/track/site`.
- Clientes de e-mail: `/uploads/*`, `/api/track/open`, `/api/track/click`,
  `/unsubscribe`.
- Meta: baixa a mídia dos modelos em `/uploads/*` a cada envio de WhatsApp.

Saída (o firewall de saída precisa permitir):

- SMTP para `email-smtp.<região>.amazonaws.com` na porta 587 (TLS). Muitos
  provedores bloqueiam 25, 465 e 587 por padrão; confirmar antes da janela.
- HTTPS para `graph.facebook.com` (Meta), `api.twilio.com`, `app.nrg.ia.br`
  (NRG Hub) e os hosts de `WEBHOOK_SAIDA_HOSTS`.
- Se o NRG Hub ou outro parceiro tiver lista de IPs permitidos, o IP novo
  precisa entrar nela. A entrega de e-mail não depende do IP do servidor (sai
  pelo SES).

## 6. Dimensionamento

Medido em 04/12/2026 no host atual (23,5 GiB, compartilhado com 13 projetos):

| Container | RAM em uso |
|---|---|
| app | 8,0 GiB (anomalia, ver seção 7; necessidade real estimada entre 1 e 2 GiB) |
| worker, whatsapp-worker, sms-worker, automation-worker | 50 a 95 MiB cada |
| db | 175 MiB residente |
| redis | 16 MiB |

Recomendação: 4 vCPU, 8 GiB de RAM, 80 GB de SSD. A CPU pesa no deploy, não
na operação: a imagem é construída no servidor (`npm ci` e `next build`; no
host atual, disputando com os outros projetos, levava de 14 a 25 minutos) e o
`ffmpeg` regrava vídeos de WhatsApp. Disco: imagem e cache de build do Docker
crescem a cada deploy (no host atual havia 55 GB de cache recuperável);
prever `docker builder prune -f` periódico. Tamanho do banco e dos uploads:
comandos na seção 9.

## 7. Memória do app: o que a infra precisa saber

Os 8 GiB não são necessidade do sistema. Diagnóstico pelo código em 04/12:
nenhuma conexão ou cache cresce sem teto (pool do Postgres, cliente Redis,
filas e transporte SMTP são únicos por processo; não há mapas em memória que
acumulem). O suspeito é a rota `/uploads/<arquivo>`
(`app/uploads/[name]/route.ts`): ela lê o arquivo inteiro em memória a cada
pedido, e é chamada por cada imagem de cada e-mail aberto e pelo download do
vídeo de cabeçalho (até 16 MB) que a Meta faz a cada envio de WhatsApp. Esse
volume de buffers grandes fragmenta o alocador de memória do Node (glibc) e o
processo não devolve memória ao sistema. No PM2 o app era reiniciado ao
passar de 1 GB (`max_memory_restart`); no compose não há limite, por isso o
crescimento só apareceu agora.

Para o servidor novo, três medidas, da mais eficaz à rede de segurança:

1. O nginx serve `/uploads/` direto da pasta, sem passar pelo Node:

   ```nginx
   location /uploads/ {
       alias /root/avante-mail-uploads/;
       try_files $uri =404;
       types {
           image/png png; image/gif gif; image/jpeg jpg jpeg;
           image/svg+xml svg; application/pdf pdf; video/mp4 mp4;
       }
       add_header Cache-Control "public, max-age=31536000, immutable";
       add_header X-Content-Type-Options nosniff;
   }
   location ~ ^/uploads/.*\.svg$ {
       alias /root/avante-mail-uploads/;
       rewrite ^/uploads/(.*)$ /$1 break;
       add_header Content-Security-Policy "default-src 'none'; style-src 'unsafe-inline'";
       add_header Cache-Control "public, max-age=31536000, immutable";
       add_header X-Content-Type-Options nosniff;
   }
   ```

   A rota do app continua existindo como reserva; nada muda no código.
2. `MALLOC_ARENA_MAX=2` no ambiente do serviço `app` (e dos workers) no
   `compose.yaml`. Reduz a fragmentação do glibc. Mudança no repositório.
3. Limite de memória no serviço `app` (por exemplo 2 GiB) com
   `restart: unless-stopped`, para o processo reiniciar em vez de consumir o
   host. Mudança no repositório, só depois das duas acima.

Como confirmar o diagnóstico no host atual antes de mudar (só leitura):

```bash
sudo docker exec avante-mail-app-1 sh -c 'grep -E "^(anon|file|active_file|inactive_file|shmem) " /sys/fs/cgroup/memory.stat'
```

`anon` perto de 8 GiB confirma memória do processo; `file` grande seria cache
de disco, que não é problema.

```bash
sudo docker exec avante-mail-app-1 sh -c 'for p in /proc/[0-9]*; do printf "%s\t%s\t%s\n" "${p#/proc/}" "$(grep VmRSS $p/status | tr -s " \t" " ")" "$(tr "\0" " " < $p/cmdline | cut -c1-70)"; done'
```

Mostra se é o processo `next start` sozinho ou se há `ffmpeg` pendurado.

```bash
sudo awk '$7 ~ /^\/uploads\//{n++; b+=$10} END{print n " pedidos a /uploads, " int(b/1024/1024) " MiB servidos pelo Node"}' /var/log/nginx/access.log
```

Conta quanto o app serviu de arquivos no log atual do nginx.

## 8. Roteiro de cutover (sugestão)

1. Preparar o host novo: Docker Engine, Compose v2, rsync, nginx com certbot,
   chave ssh do Fernando. Liberar saída SMTP 587.
2. Criar `/root/avante-mail/` e copiar para lá o `.env` e o `.env.local`.
   `rsync -a` da pasta de uploads para `/root/avante-mail-uploads`.
3. Primeiro deploy a partir do Mac (`deploy.sh` com o `AVANTE_DEPLOY_SERVER`
   novo): constrói a imagem, sobe db e redis vazios, roda as migrações e sobe
   tudo. Conferir `curl 127.0.0.1:3000/api/health` no host novo.
4. Ensaio de carga: `pg_dump` do atual e `pg_restore` no novo (banco
   `avante_mail`, usuário `avante`). Testar login e telas no host novo pelo IP
   ou por `/etc/hosts`.
5. Janela de corte (sem campanha em andamento nem agendada; conferir na tela
   de campanhas):
   1. no host atual, parar os workers primeiro, para ninguém enviar em dobro:
      `docker compose stop worker whatsapp-worker sms-worker automation-worker`,
      depois `docker compose stop app`;
   2. `pg_dump` final e cópia do `redisdata` (ou aceitar fila vazia);
      restaurar no novo;
   3. `rsync` final dos uploads;
   4. DNS para o IP novo, emitir o certificado, `docker compose up -d` no novo;
   5. testar `/api/health`, login, um e-mail de teste e um WhatsApp de teste.
      Os webhooks da Meta e do SNS chegam por domínio; conferir no painel da
      Meta que o webhook responde.
6. Manter o stack antigo parado (não apagado) por uma semana. Depois
   `docker compose down -v` e remover o bloco do nginx e o certificado no host
   antigo.

## 9. Comandos para levantar os tamanhos (host atual, como root)

```bash
sudo docker exec avante-mail-db-1 psql -U avante -d avante_mail -c "select pg_size_pretty(pg_database_size('avante_mail'))"
```

```bash
sudo du -sh /root/avante-mail-uploads
```

```bash
sudo docker system df -v | grep avante-mail
```

```bash
sudo crontab -l
```

```bash
sudo grep -l 'mail.avantetools' /etc/nginx/sites-enabled/*
```

O último mostra qual arquivo do nginx é o do Campanhas; é esse bloco inteiro
que vai para o host novo.

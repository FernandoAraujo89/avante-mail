#!/bin/bash
# Conferência só de leitura do Campanhas na VM nova.
echo "=== containers"
docker ps -a --filter name=avante-mail --format '{{.Names}}\t{{.Status}}\t{{.Image}}'
for w in worker whatsapp-worker sms-worker automation-worker; do
  echo "=== log $w (últimas 8 linhas)"
  docker logs --tail 8 "avante-mail-$w-1" 2>&1 | cut -c1-200
done
echo "=== saída SMTP"
H=$(docker exec avante-mail-worker-1 printenv SES_SMTP_HOST 2>/dev/null)
P=$(docker exec avante-mail-worker-1 printenv SES_SMTP_PORT 2>/dev/null)
echo "host=$H porta=${P:-587}"
timeout 6 bash -c "</dev/tcp/$H/${P:-587}" && echo "SMTP alcançável" || echo "SMTP BLOQUEADO"
echo "=== dados mais recentes no banco"
docker exec avante-mail-db-1 psql -U avante -d avante_mail -At -c "select 'modelo mais novo: '||name||' '||created_at from whatsapp_templates order by created_at desc limit 1" -c "select 'campanha mais nova: '||name||' '||created_at from campaigns order by created_at desc limit 1" -c "select 'contatos: '||count(*) from contacts" -c "select 'banco: '||pg_size_pretty(pg_database_size('avante_mail'))"
echo "=== uploads"
du -sh /root/avante-mail-uploads 2>/dev/null; ls /root/avante-mail-uploads 2>/dev/null | wc -l
echo "=== memória"
docker stats --no-stream --format '{{.Name}}\t{{.MemUsage}}' | grep avante-mail

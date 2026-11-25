import { config } from "dotenv";
import { Client } from "pg";

// Migração idempotente: o GANHO separado por funil do CRM (25/11/2026).
//
// - lead_stages.funis_de_ganho: ids dos funis do CRM cujo negócio GANHO traz
//   o lead a esta etapa. É o que separa "Virou parceiro WL", "Virou parceiro
//   Indicador" e "Virou cliente final", cada uma com a sua lista de conversão.
//
// Só acrescenta uma coluna vazia. Enquanto nenhuma etapa declarar funil
// (/leads/etapas, no lápis), todo ganho continua caindo em `comprou`, como
// sempre. Roda DEPOIS de migrate-etapas-e-qualificacao.ts (ordem alfabética do
// loop do deploy), que cria a tabela.

config({ path: ".env.local" });

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("[MIGRATE] DATABASE_URL não definida.");
  process.exit(1);
}

const needsSsl = /sslmode=require|neon\.tech/.test(url);
const client = new Client({
  connectionString: url,
  ssl: needsSsl ? { rejectUnauthorized: false } : undefined,
});

async function main() {
  await client.connect();

  const { rows } = await client.query(
    `select 1 from information_schema.tables where table_name = 'lead_stages'`
  );
  if (rows.length === 0) {
    console.log("[MIGRATE] lead_stages ainda não existe: nada a fazer.");
    return;
  }

  console.log("[MIGRATE] lead_stages.funis_de_ganho...");
  await client.query(
    `ALTER TABLE lead_stages ADD COLUMN IF NOT EXISTS funis_de_ganho text[]`
  );

  console.log("[MIGRATE] ganhos por funil: ok.");
}

main()
  .catch((error) => {
    console.error("[MIGRATE] falhou:", error);
    process.exitCode = 1;
  })
  .finally(() => client.end());

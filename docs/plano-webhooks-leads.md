# Plano — Gestão de leads, entrada por webhook e Lead Score

Objetivo: capturar leads de fora (Make, formulários, anúncios) com a **origem
completa** (UTMs), mantê-los numa **lista própria**, e pontuá-los conforme os
pontos de contato com os canais da Avante.

---

## ▶ ESTADO ATUAL (05/08/2026)

**As seis fases estão prontas.**

| Fase | Situação | Commit |
|---|---|---|
| A — Entrada por webhook + UTMs | ✅ produção | `1984395` |
| — Correção do consentimento | ✅ produção | `5060116` |
| B — Campos de lead + travas | ✅ produção | `71ba61e` |
| D — Área de Leads + cadastro de origens | ✅ produção | `06aa4f5` |
| C — Lead Score | ✅ produção | `7b3ad17` |
| E — Rastreio do site | ✅ produção | `b54eb69` |
| F — Webhook de saída | ✅ feita | |

**O plano está completo.** As seis fases existem; o que falta é operação, não
construção: ligar uma origem de webhook (fase A), colar a tag no site e decidir
o consentimento (fase E), e autorizar destinos de saída (fase F).

**A ordem mudou:** a fase D veio antes da C porque o usuário pediu a separação
da gestão de leads e o cadastro de origens pela tela.

### O Lead Score (fase C)

Migração: `scripts/migrate-lead-score.ts`. O motor vive em `lib/leads/score.ts`
e roda no ciclo do worker de automações — em `try` próprio, para uma falha na
pontuação não derrubar o que move campanha.

| Peça | Onde |
|---|---|
| Cálculo, decaimento e faixas | `lib/leads/score.ts` |
| Recálculo a cada 10s (quem teve evento novo) | `worker/automation-worker.ts` |
| Passagem diária (aplica o decaimento em quem parou) | idem, guardada por `app_settings` |
| Modelo editável | `/leads/pontuacao` |
| Conta aberta | `/leads/[id]` (card Pontuação) |

**Derivado, nunca incrementado:** cada cálculo relê `contact_events` do zero, e
é isso que faz mudar um peso valer para o histórico inteiro. Salvar na tela de
Pontuação recalcula todo mundo na hora — sem isso, a regra nova conviveria com
números velhos até a madrugada e ninguém confiaria no valor.

**Decaimento por meia-vida de 30 dias.** Verificado com três leads de eventos
idênticos e idades diferentes: 32 → 16 → 4 pontos (hoje, 30 dias, 90 dias).

**Só a virada de FAIXA vira evento** (`lead_score_changed`). O número muda a
cada passagem por causa do decaimento; registrar toda variação encheria a linha
do tempo sem informar nada. Os tipos sem regra ativa ficam fora da detecção de
"quem precisa recalcular" — inclusive o próprio `lead_score_changed`, que senão
pediria um recálculo a cada recálculo.

**É gatilho de automação** desde `12e2d99`, com escolha de faixa no editor
("virou quente", "esfriou", ou qualquer mudança).

### Qualificação e etapa: o que o agente manda (05/08/2026)

Migração: `scripts/migrate-etapas-e-qualificacao.ts`.

Um **agente** conversa com o lead da campanha, qualifica, e manda para cá por
webhook. Depois ele acompanha o lead no **Pipedrive** e avisa de novo quando o
lead anda no funil. Não existe ponte de "entregar ao comercial": o lead já
nasce lá.

Duas informações, com o mesmo dono desde 27/08/2026:

| | Quem define | Onde mora | Por quê |
|---|---|---|---|
| **Qualificação** | campo "Lead qualificado" do Pipedrive | tabela `lead_qualifications`, editável em `/leads/qualificacoes` | era constante de código ("playbook nosso, estável") até o campo do Pipedrive ganhar opções que o código não conhecia — "Promissor: Baixo potencial", "Não", "Não identificado" — e toda entrega com elas ser recusada. Migração: `scripts/migrate-qualificacoes.ts`; os 4 slugs antigos foram preservados (é o que `contacts.qualification`, as regras de pontos e os gatilhos carregam) e o texto do playbook foi junto para a tabela |
| **Etapa** | funil do Pipedrive (deles) | tabela `lead_stages`, editável em `/leads/etapas` | muda quando o comercial quiser; como constante, cada etapa nova virava um deploy nosso — e até lá o webhook seria recusado |

**Os dois entram pela MESMA porta** (`/api/webhooks/entrada/{slug}`), com
`qualification` e `stage` no mapeamento da origem. Reusar a porta traz junto
autenticação, janela anti-repetição, log do corpo cru e reprocessamento — que
seriam reescritos numa rota nova.

**Eles SOBRESCREVEM, ao contrário de nome e empresa** (que só completam
lacunas). São o motivo do webhook existir: o agente sabe mais, e mais recente,
sobre os dois do que qualquer coisa daqui.

**Aceitam texto de conversa, não só slug.** "Sim: Experiente" vira
`experiente`; "Passou por apresentação de produto" vira
`apresentacao-de-produto`. O agente manda o que ele fala; recusar por causa de
um acento perderia a informação inteira.

**TRAVA: contato que não é lead não vira lead por webhook.** Um parceiro que
aparecesse num payload do agente teria `stage` preenchido e sairia calado de
toda campanha de parceiro. A entrega é aceita, o resto é aplicado, e a recusa
fica registrada em `webhook_deliveries.resultado.recusas` — mesmo princípio da
trava 1: o erro precisa aparecer, não sumir.

**Etapa marcada como "encerra a nutrição"** (ex.: Comprou) chama
`encerrarPercursosDoContato`. Mora na etapa, e não numa automação, porque é a
única ação que nenhum passo sabe fazer — não existe "encerre os outros fluxos".

**ORDEM: encerrar ANTES de emitir `lead_stage_changed`.** A automação que reage
a "comprou" (marcar a tag de ganho, avisar alguém) precisa poder rodar; se o
evento saísse primeiro, o percurso novo nasceria e morreria no mesmo instante.

Tudo o mais que a etapa deva provocar é **automação**, com gatilho `Lead andou
no funil` (com escolha de etapa) ou `Lead foi qualificado` (com escolha de
qualificação). Um mecanismo só para cada coisa.

**A etapa NÃO se muda pela tela.** Ela espelha o Pipedrive; um controle manual
seria uma segunda fonte da verdade sobre o mesmo fato, e as duas divergiriam no
primeiro dia em que alguém mexesse só de um lado.

**A exclusão de lead é REAL e mora nas duas telas** — botão na ficha e seleção
com caixas na listagem. Apaga o contato inteiro; o banco leva junto (cascata) a
linha do tempo, as listas, os percursos e os envios. A entrega de webhook que
criou o lead sobrevive com `contact_id` nulo, para o log de recebimento não
abrir buraco.

Não é arquivamento porque o motivo mais provável de usar isto é pedido de apagar
dado pessoal, e um lead "excluído" que continua na tabela não atende o pedido.
As duas rotas recusam quem **não** é lead (`stage` nulo): a listagem só mostra
lead, mas o corpo da requisição é um id qualquer, e sem a condição um id de
parceiro apagaria da base de campanha alguém que a área de Leads nem enxerga. No
lote, quem foi recusado volta em `recusados` e a tela diz — some da conta seria
pior, porque diria "5 excluídos" tendo apagado 3.

A janela conta **eventos e envios de verdade** (consulta própria), e não o
tamanho das listas da ficha, que são cortadas em 50 e 20 — senão diria "50
eventos" para quem tem 200. E avisa que o lead **volta** se o agente reenviar o
contato: sem isso, a exclusão pareceria ter falhado.

**A qualificação pontua.** Quatro regras semeadas em `lead_score_rules`, com
`condition` por qualificação — Experiente 30, Alto Potencial 25, Intermediário
15, Iniciante 8. Editáveis em `/leads/pontuacao` como qualquer outra regra — e
também pela coluna Pontos de `/leads/qualificacoes`, que edita (ou cria) a
mesma regra e recalcula a base na hora. Qualificação nova entra sem pontos até
o time decidir o peso.

**Só as etapas que o usuário nomeou foram semeadas** (`qualificado`,
`apresentacao-de-produto`, `comprou`). O resto do funil se cadastra na tela:
inventar o funil dos outros é exatamente como a tela passa a mentir — já
aconteceu com as páginas do site no rastreio, e o custo foi retrabalho.
*(Até 14/09/2026, quando o usuário pediu o funil inteiro — lido do próprio
Pipedrive, não inventado. Ver "Funil completo, pontuado, em dois funis".)*

Três vocabulários convivem na ficha e não são a mesma coisa: **faixa** é
temperatura (o sistema calcula), **qualificação** é quem o lead é (o agente
decide), **etapa** é onde ele está no funil do Pipedrive.

### Sincronização com o Pipedrive (27/08/2026)

Migração: `scripts/migrate-pipedrive-sync.ts`. Código: `lib/pipedrive/`.

A porta de webhook ficou TRÊS SEMANAS pronta para receber `etapa` e
`qualificacao` — e nenhuma das 311 entregas jamais trouxe os campos: o cenário
do Make que deveria mandá-los nunca foi montado, sem erro em lugar nenhum. Só
um funil parado (288 leads, todos na etapa de entrada, zero qualificações).
Integração por evento falha assim, em silêncio.

Por isso a ligação virou **reconciliação (pull)**: o worker de automações
consulta a API do Pipedrive a cada 5 minutos (deals do funil com `update_time`
desde a marca-d'água em `app_settings`), casa por e-mail/telefone e aplica
qualificação, marco do funil e compra. Converge sozinha, e a PRIMEIRA passada
(sem marca) é o backfill do que já existia. Sem `PIPEDRIVE_API_TOKEN` no
ambiente ela fica quieta — avisa uma vez no log e segue.

**Config por env:** `PIPEDRIVE_API_TOKEN` (Preferências pessoais → API),
`PIPEDRIVE_PIPELINE` (padrão "White Label - Inbound" — desde 14/09/2026 só vale
sem `pipedrive_funis` em app_settings), `PIPEDRIVE_CAMPO_QUALIFICACAO` (padrão
"Lead qualificado").

**A tradução funil de vendas → marcos de marketing morava nos APELIDOS da
etapa** (`lead_stages.aliases`, editáveis no lápis de `/leads/etapas`): as 8
etapas do funil de lá caíam nos marcos daqui ("Analisando proposta" →
`apresentacao-de-produto`). *Até 14/09/2026 — desde então o funil daqui é o de
lá, etapa por etapa, e o apelido serve à mesma etapa com outro nome.* Deal
GANHO vira `comprou` — vem do status, não de etapa. Deal PERDIDO só mexe se uma etapa `perdido` for cadastrada (decisão de
negócio em aberto: perdido pode merecer trilha de recuperação, não
encerramento).

**Chegar numa etapa pode CONVERTER em parceiro**
(`lead_stages.convert_list_id`, no mesmo lápis): o lead sai do funil, entra na
lista escolhida e deixa as de leads — a mesma mecânica da conversão manual da
ficha, agora em `lib/leads/mudanca.ts`, que é a REGRA ÚNICA de mudança
(webhook, sincronização e ficha usam a mesma: encerrar percursos ANTES do
evento da etapa, converter DEPOIS dele). Semeada em produção: `comprou` →
"Parceiros WHITE LABEL".

No painel de `/leads`, etapa que converte mostra o ACUMULADO de quem já chegou
(contado na linha do tempo), não a contagem ao vivo — que seria um zero eterno,
já que quem chega vira parceiro na hora.

O push pelo Make (Pipedrive → Watch Deals → nossa porta de entrada) continua
possível por cima, como redução de latência; a correção não depende dele.

### Sincronização com o NRG Hub (23/10/2026)

A Avante deixou o Pipedrive; o CRM é o **NRG Hub** (app.nrg.ia.br), que
implementou o contrato do documento "Integração CRM × Campanhas Avante" (15/10):
API de leitura em `/api/v1` (funis, etapas, negócios com `updated_since` e
cursor, pessoas por id, opções do campo de qualificação) e **webhook de saída**
com o modelo "Campanhas Avante" (negócio + pessoa + origem, cabeçalho
`Authorization: Bearer`).

**As duas vias ligadas:**
- **Webhook (tempo real):** origem `nrg-hub` em `/leads/origens`, mapeada para
  o formato do Hub (`pessoa.nome`, `pessoa.emails.0`, `pessoa.telefones.0`,
  `pessoa.id` → id externo, `negocio.etapa_efetiva_do_lead` → etapa,
  `negocio.qualificacao`, `negocio.origem.utm_*`, `pessoa.etiquetas` → tags).
  No Hub: Marketing › Integrações › Webhooks de saída, modelo "Campanhas
  Avante", funil "White Label - Inbound".
- **Leitura da API (reconciliação, a cada 5 min):** a MESMA sincronização de
  `lib/pipedrive/sync.ts`, agora com um cliente por CRM na mesma interface
  (`lib/nrg/client.ts` ao lado de `lib/pipedrive/client.ts`). Com
  `NRG_HUB_API_TOKEN` no ambiente o CRM ativo é o Hub (`crmAtivo()` em
  `lib/pipedrive/funis.ts`); sem ele, o Pipedrive — comportamento antigo.
  Funis por nome em `CRM_FUNIS` (vários, por vírgula; padrão "White Label -
  Inbound"); `NRG_HUB_URL` só se o endereço mudar. Desde 23/10 à tarde:
  `White Label - Inbound,Funil Outbound (Prospecção),Indicador` — o token e o
  webhook do Hub marcam os mesmos três. Apelidos cadastrados para eles:
  "Em análise" → agendar-apresentacao-parte-tecnica, "Agendar proposta
  comercial" → apresentar-proposta-comercial, "Aguardar assinatura" →
  aguardar-assinatura-e-pagamento; "Não consegui contato" (Outbound) fica sem
  equivalente de propósito (o lead não se move). SDR e IA SDR têm as mesmas
  etapas, mas NÃO aparecem em Marketing › Integrações para este usuário: um
  admin do Hub precisa liberar esses funis para o Marketing antes de entrarem.
  Leads (SDR por IA), Cliente Final e Geladeira ficaram de fora por decisão.

**O que mudou no código:** ids de funil, etapa, negócio e pessoa viraram
TEXTO (UUIDs no Hub; os números do Pipedrive viram "123") — migração
`migrate-sincroniza-nrg-hub.ts` converte `pipedrive_deals.id/pipeline_id/
person_id` para text. As chaves de app_settings são POR CRM (`nrg_funis`,
`nrg_sync_desde:<id>`, `nrg_releitura_*`…; as `pipedrive_*` ficam intactas):
o Hub começa do zero com o backfill, e os negócios do Pipedrive no espelho não
entram na decisão (ela filtra pelos funis acompanhados). A qualificação no Hub
vem como rótulo ("Sim: Experiente"), não como id de opção — `rotuloDaOpcao`
aceita os dois. Teste de ponta a ponta: `scripts/testar-sync-funis.ts`
(API de mentira, ids em texto).

**Funil do lead (23/10, à tarde):** `contacts.crm_funil` guarda o NOME do
funil do CRM — a sincronização grava o funil do negócio que decidiu a etapa
(`DecisaoDoLead.funil`), e o webhook o campo mapeado `pipeline`
(`negocio.funil` no Hub). Aparece na ficha do lead e como coluna e filtro em
`/leads` (inclui "sem funil conhecido"). Só informativo: a etapa continua
sendo a régua única.

**Motivo da perda (12/11/2026), para o remarketing:** a API do Hub manda em
cada negócio `motivo_perda` e `fechado_em`, que até aqui eram descartados. O
espelho guarda os dois (`pipedrive_deals.motivo_perda/fechado_em`; motivo só
em negócio `lost`) e a decisão leva ao lead (`DecisaoDoLead.perda` →
`contacts.crm_motivo_perda/crm_perdido_em`): com TODOS os negócios vivos
perdidos, o motivo da perda mais recente (se ela veio sem motivo, o da
anterior que tiver) e a data dela; com negócio aberto ou ganho, os dois são
limpos; sem negócio vivo, não mexe. Em `/leads`: filtro "Motivo da perda"
com a contagem de cada motivo (mais "Perdido sem motivo no CRM", a lacuna do
preenchimento lá) e "Motivo: …" embaixo da etapa; selo na ficha. Só
informativo, sem evento nem régua. A migração
`migrate-sincroniza-nrg-motivo-perda.ts` acrescenta as colunas e, uma vez só,
adianta a releitura completa (apaga `nrg_releitura_ultima`) para os
perdidos antigos ganharem o motivo na passada seguinte. Pela documentação do
Hub, troca de motivo por função administrativa (catálogo) pode não mudar
`alterado_em` — a releitura diária cobre. O webhook não mapeia o motivo: a
sincronização de 5 min basta. Em produção (12/11, 19h UTC): 1.338 leads
perdidos, 1.328 com motivo, 37 motivos.

**Tags de motivo de perda (12/11/2026), para as automações de remarketing:**
campanha nunca inclui lead (trava 2), então o remarketing de lead é por
automação, e a automação dispara por "Tag adicionada". Cada lead perdido
carrega UMA tag `perda: <motivo>` (minúsculas, vírgula vira " - " porque a
ficha do contato separa tags por vírgula, ponto final cai, até 80
caracteres — `lib/leads/tags-de-perda.ts`). Entra com a perda, troca com o
motivo, sai quando o lead reabre ou compra; grava só quem muda, com
`tag_added`/`tag_removed`. DESLIGADO por padrão (`app_settings`
`leads_tags_motivo_perda` = quando foi ligado): o motor consome cada evento
uma vez, contra as automações ativas naquele instante, então tag aplicada
antes da automação existir não dispara nada depois. A ordem em
`/leads/motivos-de-perda` (tabela motivo → tag com botão de copiar) é: criar e
ativar a automação com as tags, e só então ligar — ligar marca na hora todos
os leads perdidos com motivo (decisão do Fernando: os já perdidos entram).
Depois disso a sincronização mantém a tag de cada lote recalculado.
Desligar só para de manter; as tags ficam.

**Ganho separado por funil (25/11/2026):** até aqui todo negócio ganho caía em
`comprou` e convertia para UMA lista ("Parceiros WHITE LABEL"), fosse qual
fosse o funil. Quem fechava em Cliente Final ou Indicador virava parceiro
White Label e recebia as campanhas de parceiro e o Avante News. Agora a etapa
de ganho pode ser uma por funil: `lead_stages.funis_de_ganho` (ids dos funis
do CRM, no lápis de `/leads/etapas`) diz em quais funis o ganho traz o lead a
esta etapa, e a lista de conversão de cada etapa separa os públicos:

| Ganho no funil | Etapa | Lista |
|---|---|---|
| White Label - Inbound, Funil Outbound (Prospecção) | Virou parceiro WL | Parceiros White Label |
| Indicador | Virou parceiro Indicador | Parceiros Indicadores |
| Cliente Final | Virou cliente final | Clientes Finais |

A regra é uma só (`etapaDoFunilDeGanho` em `lib/leads/etapas.ts`) nas duas
portas: a sincronização acha pelo id do funil do negócio ganho
(`lib/pipedrive/regra.ts`, vale o ganho mais recente num funil com etapa
própria) e o webhook pelo nome do funil (`pipeline`), resolvido pelos funis da
última passada. Ganho em funil sem etapa própria continua em `comprou`; sem
nenhuma etapa com funil declarado, nada muda. Um funil pertence a uma etapa
só (a API recusa o segundo). Por id e não por nome: renomear um funil no Hub
não pode mandar cliente final para a lista de parceiros em silêncio.

Quem foi convertido ANTES se acerta em `/leads/distribuicao` (Ganhos por
funil): a conferência lê os negócios ganhos do espelho (`pipedrive_deals`),
compara com as listas de cada parceiro/cliente e propõe entrar na lista do
funil que ganhou e sair das outras listas de etapa de ganho
(`lib/leads/distribuicao.ts`, pura; `distribuicao-db.ts`). Só fala de quem
tem negócio ganho num funil configurado: contato sem ganho no CRM fica onde
está. Quem ganhou em dois funis fica nas duas listas. Aplica alguém na tela
(ou a sincronização, com o acerto automático ligado, ver adiante), e é correção: os eventos de lista ficam na linha do tempo
já processados (nenhuma automação de "entrou na lista" dispara), a chegada
registrada em `comprou` passa a dizer a etapa certa (`paraAntes` guarda a
antiga) e quem sai de uma lista tem os percursos em andamento encerrados. No
relatório, com mais de uma etapa de ganho elas são saídas paralelas (cada uma
conta quem chegou nela, e a taxa é sobre o último degrau antes do ganho).
Junto: a entrega do webhook que converte o lead não o devolve mais à lista de
leads. Migração `migrate-ganhos-por-funil.ts` (só a coluna).

Dois acertos do mesmo dia, achados na publicação: (1) `migrate-leads-travas.ts`
roda em todo deploy e devolvia à etapa `novo` quem não tinha estágio, estava
na lista de leads e tinha data de entrada, o que incluía os convertidos pelo
webhook (que voltavam à lista de leads): 30 parceiros e clientes viraram lead
de novo no deploy de 25/11, e 15 no de 12/11. Agora quem tem a conversão na
linha do tempo fica de fora. (2) Lead PARADO numa etapa que converte (criado
pelo webhook direto no ganho) nunca convertia, porque não havia chegada;
`aplicarMudancaDoLead` converte quando a notícia confirma que ele continua
ali, sem novo evento de etapa.

Terceiro acerto (25/11, visto pelo Fernando no filtro "Virou parceiro WL" de
`/leads`, que mostrava 74 contatos e só 20 eram de funil White Label): o
filtro e o cartão de uma etapa que converte contam quem tem uma chegada nela
na linha do tempo, e a conferência só corrigia a ÚLTIMA chegada de ganho. Quem
foi convertido errado e depois certo ficava com as duas e seguia contando em
parceiro WL. A conferência agora corrige TODAS as chegadas em etapa de ganho
que não são do contato. O filtro e o cartão passaram a contar só quem continua
convertido (negócio reaberto no CRM devolve o contato a lead), e os textos
deixaram de chamar todo ganho de "parceiro": o selo da linha é o nome da etapa.

Acerto automático (25/11, pedido do Fernando: "o sistema deve verificar no Hub
qual o tipo de cliente e, quando fechar, encaminhar para a lista certa"). O
Hub não tem campo de tipo de cliente: o tipo É o funil do negócio ganho, e é
por ele que tudo se decide. Quem ganha já entrava na lista certa; faltava o
sistema manter sozinho quem já era parceiro ou cliente. Agora a sincronização
com o CRM, no fim de cada passada (passo 4 de `lib/pipedrive/sync.ts`), aplica
a conferência inteira (`acertarListasPelosGanhos`), com o interruptor de
`/leads/distribuicao` LIGADO (`app_settings.leads_ganhos_por_funil_automatico`,
desligado por padrão; ligar acerta todos na hora). Mesmas garantias do acerto
na tela (evento já processado, percurso encerrado para quem sai de lista), e o
evento leva `automatico: true`. Ligado, o CRM manda: quem tem negócio ganho só
em Cliente Final e é posto à mão na lista de parceiros sai na passada seguinte;
para ficar nas duas, o ganho precisa existir nos dois funis. O acerto tem try
próprio, e uma falha nele não desfaz a passada. Conferência de ponta a ponta:
`npx tsx scripts/testar-acerto-automatico.ts` (banco de desenvolvimento, CRM de
mentira; não roda onde há etapa de ganho de verdade configurada).

**Caminho de volta (23/10, fim da tarde) — todo lead existe no Hub:** o
Fernando decidiu que não pode haver lead "sem funil conhecido": os funis do
Hub são os do Campanhas. Token e webhook do Hub passaram a cobrir os SEIS
funis liberados ao usuário (White Label - Inbound, Funil Outbound, Indicador,
Leads, Cliente Final, Geladeira), com apelidos para as etapas dos funis Leads
("Todos leads" → qualificado, "Mensagem entregue" → realizar-contato,
"Qualificando lead" → qualificar-lead, "Agendar apresentação" → agendar-…) e
Cliente Final ("Leads novos" → qualificado, "Agendar/Realizar apresentação
técnica", "Analisar proposta"). Geladeira ("Stand-by", "Recontatar") e "Falha
no envio" não têm equivalente: o lead não se move, só ganha o funil. SDR e
IA SDR foram liberados pelo admin do Hub no mesmo dia.

**Caminho de ida REMOVIDO (3/11/2026) — o Campanhas só lê o Hub:** entre
23/10 e 3/11 existiu um envio de cada lead novo daqui (origem ≠ nrg-hub) à
fonte de captação do Hub (`NRG_HUB_CAPTACAO_URL`, `lib/nrg/captacao.ts`,
mais a carga única `scripts/enviar-leads-ao-hub.ts`). Isso DUPLICAVA leads no
Hub: ele já capta os mesmos formulários (Meta, site) por conta própria, e o
mesmo lead chegava pelos dois lados com segundos de diferença — o Hub chegou
a responder 500 "Failed to create contact" nos casos em que já tinha o
contato. Decisão do Fernando: o Campanhas nunca envia lead ao Hub; a troca é
de mão única, Hub → Campanhas (webhook de saída do Hub + API de leitura). A
variável saiu do `.env.local` do servidor (backup em /root/backups) e o
código foi removido. Se a fonte "Campanhas Avante" ainda existir em Marketing
› Fontes de lead do Hub, pode ser apagada — nada mais a chama.

**Virada:** token do Hub no servidor (`NRG_HUB_API_TOKEN`), `PIPEDRIVE_API_TOKEN`
removido — a sincronização antiga para sozinha, e a primeira passada do Hub lê
os funis inteiros. Etapas do funil "White Label - Inbound" no Hub têm os mesmos
nomes das daqui (Pesquisa … Aguardar assinatura e pagamento); o funil "Leads"
(SDR por IA) tem nomes próprios e NÃO é acompanhado — se um dia for, cadastrar
apelidos em `/leads/etapas`.

### Funil completo, pontuado, em dois funis (14/09/2026)

Migração: `scripts/migrate-sincroniza-funil-completo.ts`. Conferência de ponta
a ponta (banco de dev + API de mentira): `npx tsx scripts/testar-sync-funis.ts`.

Pedido do usuário: trazer TODAS as etapas do funil "White Label - Inbound", com
uma pontuação coerente — e acompanhar também o funil "SDR-TESTE-NRG".

**Os funis (lidos pela API em 14/09/2026):** 8 = White Label - Inbound, 14 =
SDR-TESTE-NRG. As mesmas 8 etapas nos dois; só a 4ª muda de nome ("Agendar
apresentação parte técnica" × "Em análise/Agendar apresentação", que virou
apelido). Nas amostras de 500 deals de cada um, nenhuma pessoa tinha negócio
nos dois — por isso um funil só aqui, e não um por funil de lá. Existe um
terceiro funil (10) com nomes quase iguais; ele NÃO é acompanhado.

**O funil daqui:**

| Posição | Etapa | Pontos |
|---|---|---|
| 10 | Lead captado (`qualificado`, a entrada) | — |
| 20 | Pesquisa | 0 |
| 30 | Realizar contato | 0 |
| 40 | Qualificar lead | 10 |
| 50 | Agendar apresentação parte técnica | 20 |
| 60 | Apresentar parte técnica | 30 |
| 61 | *Passou por apresentação de produto — desativada* | — |
| 70 | Apresentar proposta comercial | 50 |
| 80 | Analisando proposta | 70 |
| 90 | Aguardar assinatura e pagamento | 100 |
| 100 | Comprou | — |

- **A entrada perdeu o nome "Qualificado no CRM".** Na frente de "Pesquisa" e
  "Qualificar lead" ele dizia o contrário do que é: ali está quem só chegou,
  sem negócio encontrado no funil. O slug `qualificado` ficou (leads, origens,
  gatilhos), e o nome antigo virou apelido.
- **O marco "Passou por apresentação de produto" foi desativado**, na posição
  61: quem passou por ele no histórico conta até "Apresentar parte técnica" no
  funil acumulado. Gatilho de automação que esperava por ele passou a esperar
  "Apresentar parte técnica" (a migração diz quantos).
- **Os pontos são o valor de ESTAR na etapa, não um incremento.** Pesquisa e
  Realizar contato não pontuam: são a fila do vendedor, o lead não fez nada — e
  pontuar ali deixaria morno quem nem respondeu. Do "Qualificar lead" em diante
  o salto cresce perto do fechamento: a proposta já deixa o lead aquecido
  sozinha (50), e aguardar assinatura já é quente (100). "Comprou" não pontua:
  quem compra vira parceiro e sai da pontuação. Editáveis na coluna Pontos de
  `/leads/etapas` (mesma regra da tela de Pontuação, recalcula na hora).

**ESTADO, não ação (`lib/leads/score.ts`, `eventosQueContam`).** Etapa e
qualificação passaram a valer só a ATUAL. Somadas como as ações, pontuariam a
trajetória: quem andou etapa por etapa juntaria os pontos de todas, e quem o
vendedor arrastou direto (ou que a sincronização, de 5 em 5 minutos, só viu
chegando) teria só os da última — a mesma posição valendo números diferentes. O
backfill põe cada lead direto na etapa exata, então a soma nasceria errada. A
qualificação tinha o mesmo defeito: "Experiente" e depois "Não" seguia com os
pontos de experiente. O decaimento conta da chegada na etapa atual — lead
parado numa etapa esfria. Lead criado pelo webhook já numa etapa (sem evento)
pontua pela coluna do contato.

`VERSAO_DO_CALCULO` em app_settings força UMA passagem completa no primeiro
ciclo do worker novo: sem ela, quem não teve evento novo ficaria com o número
da regra antiga até a madrugada.

**Sincronização com vários funis (`lib/pipedrive/sync.ts`).** Os funis moram em
`app_settings.pipedrive_funis` POR ID (`[8,14]`) — renomear no Pipedrive não
pode parar a leitura em silêncio, e um nome com "TESTE" pede para ser
renomeado. Marca-d'água POR FUNIL (`pipedrive_sync_desde:<id>`). *Os deals eram
aplicados na ordem de `update_time` ("vale o que mudou por último") — trocado
no mesmo dia pela decisão por todos os negócios, ver abaixo.* A passada grava os nomes que
encontrou (`pipedrive_sync_funis`) e `/leads/etapas` mostra quais funis
alimentam a lista — e avisa em vermelho se um sumiu.

A migração apaga as marcas-d'água: a primeira passada depois do deploy relê os
dois funis e põe cada lead na etapa exata. Efeitos esperados dessa releitura:
automações com gatilho "Lead andou no funil" (qualquer etapa) e "Lead mudou de
faixa" recebem de uma vez os leads re-posicionados (cada contato entra uma vez
só); e o webhook de saída passa a mandar `estagio` com os slugs novos.

**Relatório: funil ACUMULADO pela posição** (`passaramPorEtapa` em
`lib/leads/etapas.ts`). "Passaram" = chegaram PELO MENOS até a etapa: a posição
mais funda de cada contato (etapa atual ou qualquer "chegou em" da linha do
tempo). Contar por etapa exata subia e descia com o vendedor pulando etapa, e a
taxa de avanço passava de 100%. A rampa ordinal validada (4 tons) é dividida
entre as etapas vizinhas — esticá-la a 10 tons deixaria degraus que o olho não
separa.

**Telas:** painel de `/leads` vira faixa com rolagem lateral no celular e grade
de colunas automáticas (mín. 9,75rem) do sm para cima; a etapa nova cadastrada
na tela entra antes da etapa final, não depois de "Comprou" (a tela não
reordena, e o funil acumulado conta pela posição).

**Etapa Perdido (15/09/2026, `scripts/migrate-sincroniza-funil-perdido.ts`).**
A maioria dos deals dos dois funis termina perdida (356 e 368 nas amostras de
500), e sem a etapa o lead ficava parado na última, com os pontos dela. O
usuário mandou criar. A sincronização já sabia o que fazer (deal perdido →
`perdido`, se existir); o que mudou em volta:

- **Não é degrau do funil.** Posição 110 (no painel ela aparece no fim, ao lado
  da outra saída), mas `etapasDoFunil` a tira da sequência do relatório e a
  consulta de alcance a ignora: com a posição dela contando, quem perdeu
  apareceria como tendo chegado até "Comprou". Quem perdeu conta nas etapas
  até onde chegou antes; o relatório mostra à parte quantos estão em Perdido.
- **Não encerra a nutrição.** Perder o negócio não é pedir para sair — é o lead
  que mais precisa de trilha de recuperação (gatilho "Lead andou no funil" →
  Perdido). É uma caixa na tela, se o time decidir o contrário.
- **0 pontos.** Como vale só a etapa atual, o lead perde os pontos da etapa em
  que estava; o que ele faz e a qualificação continuam contando.
- A migração apaga de novo as marcas-d'água: a passada seguinte relê os funis
  e aplica os deals que já estavam perdidos. Com um deal perdido e outro aberto,
  vale o aberto (decisão por todos os negócios, abaixo).

**Casamento por telefone (15/09/2026, `scripts/migrate-sincroniza-funil-telefone.ts`).**
A sincronização sempre tentou o telefone quando o e-mail não batia, e nunca
conseguiu: `libphonenumber-js` morria sob tsx (o carregador dos workers) e a
passada caía para "só e-mail" com um aviso. Na releitura de 15/09, 1.589 dos
1.811 deals ficaram sem contato. A causa: pela entrada padrão, a biblioteca
carrega a própria tabela de números, e sob tsx ela chegava embrulhada em
`{ default }`. `lib/phone.ts` passou a usar `libphonenumber-js/core` com a
tabela entregue à mão (`lerTelefone`), e `lib/sms/phone.ts` também — funciona
no Next, no Vitest, no tsx e no jiti. Nenhum código deve importar a entrada
padrão da biblioteca de novo.

O casamento agora tenta CADA telefone da pessoa (não só o primeiro) e cada um
com e sem o nono dígito (`phoneCandidatesFromWaId`, a regra do WhatsApp); o
e-mail continua vencendo quando os dois batem. `scripts/testar-sync-funis.ts`
roda sob tsx de propósito e falha nos casos de telefone se a biblioteca voltar
a quebrar lá (conferido revertendo a correção).

**Etapa decidida por TODOS os negócios do lead (15/09/2026,
`scripts/migrate-sincroniza-funil-negocios.ts`, regra em
`lib/pipedrive/regra.ts`).** Com "vale o que mudou por último", o lead com um
negócio perdido e outro aberto ia para Perdido e voltava NA MESMA PASSADA, e
cada releitura repetia a ida e a volta — linha do tempo dobrada, automação de
"Lead andou no funil" disparando duas vezes, e um perdido atualizado depois
escondendo um aberto (25 leads no dia em que o telefone passou a casar).

A regra: negócio ganho → Comprou (vence tudo); havendo aberto, vale o aberto
MAIS ADIANTADO no funil (empate: o mais recente); Perdido só quando todos estão
perdidos. Aberto com etapa que não casa não vira Perdido — não mexe e conta
recusa. A qualificação vem do negócio que decidiu a etapa ou, se ele não tiver,
do mais recente que tiver.

Para decidir pelo conjunto a passada precisa lembrar dos negócios que não
mudaram: `pipedrive_deals` é o espelho local (id, funil, nome cru da etapa,
status, pessoa, lead casado, rótulo da qualificação, `update_time`, `lido_em`).
A passada (1) grava os negócios lidos com o lead que cada um casou, (2) marca
como `fora` o que sumiu numa releitura completa, (3) decide de novo cada lead
tocado — inclusive o que perdeu um negócio — e aplica no máximo uma mudança.
Reler não mexe em quem já está certo.

**Releitura completa uma vez por dia** (`pipedrive_releitura_ultima`, 20 h):
tira da conta o negócio excluído ou movido para um funil não acompanhado
(Geladeira, por exemplo — a leitura incremental nunca mais o vê) e acha o lead
que chegou depois de o negócio dele parar de mudar. O começo da releitura fica
em `pipedrive_releitura_inicio:<id>`: quando a leitura chega ao fim (mesmo em
outra passada), o negócio com `lido_em` anterior virou `fora`. Negócio excluído
no mesmo dia continua contando até essa releitura: a API aceita pedir os
excluídos, mas não deu para confirmar sem o token que ela aceita vários status
na mesma chamada, e errar ali pararia a sincronização.

### Rastreio anônimo e costura (fase E.2, 28/08/2026)

Migração: `scripts/migrate-rastreio-anonimo.ts`. Código: `lib/track/costura.ts`.

A fase E só coletava quem JÁ estava identificado pelo token do clique de
e-mail — e ficou meses em ZERO eventos, porque nenhum lead recebeu e-mail. O
que faltava é o que as plataformas de referência fazem: **coletar o visitante
anônimo desde a primeira página e costurar retroativamente**.

- O script (v2) gera um identificador de visitante (`av_visitante`,
  localStorage, mesmas regras de consentimento/GPC/DNT do token) e envia os
  eventos mesmo sem token; a rota os guarda em `anonymous_site_events` —
  tabela separada, com a MESMA deduplicação por sessão, retenção de 90 dias
  (limpeza diária no worker).
- O visitante é opaco e SEM assinatura de propósito: ele só endereça o próprio
  histórico anônimo. A costura para dentro de uma ficha exige um dos dois
  caminhos com prova: token válido na rota de coleta (clique de e-mail), ou o
  webhook AUTENTICADO de entrada trazendo `visitorId` — o campo oculto
  `av_visitante` que o script preenche nos formulários do site (basta um
  `<input type="hidden" name="av_visitante">` no formulário e o campo
  `visitante` mapeado na origem).
- A costura (`costurarVisitante`) move o histórico com o `created_at`
  ORIGINAL — a visita de três semanas atrás decai como tal — e zera
  `lead_score_at`, então o worker repontua o lead com a história completa no
  ciclo seguinte. `esquecer` (token podre ou contato suprimido) apaga também o
  visitante do navegador.
- `/leads/rastreio` mostra o funil do anônimo: visitantes aguardando,
  eventos guardados, jornadas costuradas, visitas incorporadas.

**Fora desta fase, anotado:** token de rastreio nos links de WhatsApp exige
migrar os modelos para botão de URL com sufixo dinâmico (aprovação Meta) — é
um projeto próprio. E os formulários que vivem FORA do site (Respondi,
formulário instantâneo do Meta) não têm como carregar o `av_visitante`; para
esses leads a identificação continua vindo do primeiro clique de e-mail.

### A rede que trouxe a pessoa (fase E.3, 04/09/2026)

Migração: `scripts/migrate-score-fonte-social.ts`. Código: `lib/leads/fonte.ts`.

A pergunta era "dá para pontuar quem visitou, curtiu ou comentou no
Instagram?". A resposta continua a da seção 6.1: curtida, seguidor e visita ao
perfil **não têm identidade** em nenhuma rede. O que dá para pontuar é quem
**clica num link nosso** e chega ao site, ou vira lead — e para isso não é
preciso API da Meta nem revisão de app.

- O script (v3) lê as cinco `utm_*` da página de entrada e as segura na
  **sessão** do navegador (`av_utm`, sessionStorage, mesmas regras de guarda da
  sessão: só persiste depois do consentimento; um "não" apaga). Vão **uma vez
  por lote** (`u`), não em cada evento — repetidas em 20 eventos estourariam o
  teto do corpo.
- A rota grava no payload de `site_visited` o objeto `utm` e uma chave de
  TOPO `fonte`, normalizada (`instagram`, `facebook`, `tiktok`, `linkedin`,
  `youtube`, `google`, `whatsapp`); `site_event` leva só a `fonte`. **UTM
  vence referrer**: o referrer some quando o app abre o link no navegador de
  fora, e a UTM é a única pista que sobrevive. "Instagram", "ig",
  "instagram_bio" e "l.instagram.com" viram a mesma chave — `ig`, `fb` e
  `msg` são o que o Meta Ads manda em `{{site_source_name}}`.
- O webhook de entrada grava a mesma `fonte` no `contact_created` (UTM, senão
  canal, senão referrer). O `canal` continua cru: é texto livre da origem e
  uma automação pode estar casando com ele.
- Quatro regras novas, editáveis em `/leads/pontuacao`: visita vinda do
  Instagram/Facebook vale **o curinga + 3** e lead entrado pelo
  Instagram/Facebook, **o curinga + 5** — com o plano intocado, 6 e 15. A
  migração lê o curinga do banco na hora, e não um número fixo: em produção o
  time subiu "visitou o site" para 10, e um 6 fixo faria a visita do
  Instagram valer MENOS que uma visita qualquer (a condição vence sempre).
  Lá ela entra com 13. A migração zera `lead_score_at` para o worker
  repontuar todo mundo sem esperar a passagem diária.
- A ficha mostra "veio do Instagram" na visita e "pelo Instagram" na entrada.
  `/leads/rastreio` passou a instruir a convenção de UTM — é a parte que mais
  decide o resultado, e é operacional: sem UTM no link da bio, nos stories e
  nos anúncios, a regra nunca dispara.

**Fase 1.5 — o primeiro toque do site (04/09/2026).** Quem entra pelo
Instagram, fecha, e dias depois preenche o formulário numa visita direta
nascia como lead sem UTM: a visita antiga pontuava pela costura, mas a ficha
e o `contact_created` ficavam sem fonte. Medido em produção antes de fazer:
407 leads em 30 dias, 43 sem canal, 7 deles com pista na visita costurada.

- `lib/track/primeiro-toque.ts` (puro): a visita costurada mais antiga que
  carrega PISTA — UTM, ou referrer de fora. Visita direta não conta; referrer
  do nosso próprio domínio (home → /produtos, blog → site) também não, senão
  a aquisição seria atribuída a nós mesmos (`hostsPermitidos()` decide o que
  é nosso, por sufixo de domínio).
- A costura (`costurarVisitante`) passa a devolver o primeiro toque e a
  **preencher só os campos vazios** da ficha a partir dele: canal (a fonte
  normalizada, ou o utm_source cru), as cinco UTMs, referrer (o host) e
  página de entrada (o caminho). Primeiro toque, e não último (§3): origem
  gravada na entrada não é sobrescrita. Vale nos dois caminhos da costura —
  formulário via webhook e clique de e-mail.
- No webhook, a costura roda assim que o contato existe e ANTES do
  `contact_created`, que nasce com `canal` e `fonte` vindos do site quando o
  formulário não os trouxe — é o que faz "entrou como lead pelo Instagram"
  valer nesse caso. Lead que já existia só ganha os campos vazios; o evento
  antigo não é reescrito.
- Backfill `scripts/migrate-score-fonte-visitas.ts`: estampa `fonte` nas
  visitas anteriores à E.3 a partir do `refHost` (derivação pura), nas duas
  tabelas de eventos de site, e o evento nomeado herda a fonte da visita da
  mesma sessão. Referrer nosso ou sem rede conhecida (um `linktr.ee` sem UTM)
  fica como está. Só linhas sem fonte são tocadas — idempotente sem
  marcador. Leads afetados têm `lead_score_at` zerado.
- **De propósito fora:** preencher retroativamente o canal dos leads antigos
  a partir da visita costurada, e reescrever o `contact_created` deles. É
  inferência, não derivação; fica como passo à parte se o time quiser.

**Ainda não feito:** comentário/DM por webhook da Meta (fase 3 da resposta)
exige App Review — projeto próprio. E o link da bio é um Linktree: sem UTM
nos links dele, a visita chega como `linktr.ee` e não vira fonte.

### A regra que passou a valer (04/08/2026)

**Campanha é de parceiro, cliente e colaborador. Lead NUNCA entra — sem
exceção e sem opção.** A trava 2 deixou de ter a caixa "Incluir leads": a
opção explícita do plano original foi removida a pedido do usuário. Quem fala
com lead é a **automação de nutrição**, não a campanha.

Consequências no código:
- o `/send` sempre aplica `naoEhLead()` — não há mais condição;
- a lista de leads não aparece no seletor de listas do wizard;
- `campaigns.include_leads` continua no banco (migração da fase B) mas saiu do
  schema do Drizzle e não é lida por ninguém. Não foi derrubada porque apagar
  coluna em produção não se desfaz, e uma coluna inerte não custa nada.

### A área de Leads (fase D)

Menu próprio na sidebar, agrupado por ÁREA — "Relacionamento" (campanhas,
automações, contatos, listas) e "Leads" (gestão + origens). Ver os dois grupos
separados é o que impede tratar lead como parceiro.

| Tela | O que faz |
|---|---|
| `/leads` | funil por ETAPA, busca, filtros por qualificação, faixa e canal |
| `/leads/[id]` | ficha: qualificação (com o texto do playbook), etapa, origem completa, linha do tempo, automações; converte em parceiro |
| `/leads/etapas` | cadastro das etapas do funil do Pipedrive |
| `/leads/qualificacoes` | cadastro das qualificações (espelho do campo "Lead qualificado" do Pipedrive), com pontos do Lead Score e texto do playbook |
| Exclusão | na ficha (um) e por seleção na listagem (vários) |
| `/leads/origens` | cadastro das origens de webhook, sem script |

**Cadastro de origem pela tela:** nome (o endereço sai do nome, sem acento),
mapeamento campo a campo (incluindo qualificação e etapa), tags, chave de
consentimento,
liga/desliga, token com giro, e as últimas 50 entregas cruas.

Duas coisas que a tela ganhou e o script não tinha:
- **ensaio do mapeamento** (`POST /api/leads/origens/testar`): cola-se o corpo
  real e o sistema mostra o que sairia dele, sem gravar nada. Configurar
  mapeamento às cegas é o jeito garantido de descobrir o erro quando o lead
  some;
- **histórico de entregas na própria janela**, que é onde se lê *por que* um
  payload foi recusado.

`listId` saiu do cadastro: desde a trava 1 o destino é sempre a lista de leads,
então oferecer a escolha seria oferecer uma opção que o sistema ignora.

**O que já roda:** `POST /api/webhooks/entrada/{slug}` autenticado por token,
com mapeamento por origem, idempotência (identidade + janela de 5min) e
registro de tudo em `webhook_deliveries`. O lead entra na lista "Leads", com
UTMs, `stage = novo`, e emite os eventos que alimentam automação e score.
Colunas de origem/estágio já existem em `contacts`.

### As três travas (fase B)

Migração: `scripts/migrate-leads-travas.ts` (roda sozinha no deploy).

| # | Trava | Onde |
|---|---|---|
| 1 | Lead só entra em lista marcada como de leads | `lib/webhooks/entrada.ts` |
| 2 | Campanha exclui lead, salvo opção explícita | `app/api/campaigns/[id]/send` |
| 3 | Filtro e selo de estágio em Contatos | `app/(app)/contacts/page.tsx` |

**Quem é lead: `contacts.stage` preenchido** — e não "está na lista Leads".
A diferença importa: um PARCEIRO que preenche um formulário do site entra na
lista de leads pelo webhook, mas continua com `stage` nulo (a entrada não
sobrescreve contato existente). Pela lista, ele sumiria calado das campanhas de
parceiro; pelo estágio, ele segue parceiro — que é o que ele é. `lib/leads.ts`
é o ponto único dessa definição.

`lists.kind = 'leads'` marca a lista; o nome pode ser trocado na tela sem
desfazer a trava. A trava 1 **recusa** a lista pedida pela origem quando não é
de leads (registra `listaRecusada` na entrega) e usa a de leads no lugar —
obedecer poria o lead na lista de parceiros, e no dia seguinte ele seria
público de campanha.

`campaigns.include_leads` (padrão false, inclusive nas campanhas antigas e no
Avante News) é a opção explícita da trava 2. Ela vale no **envio**, não no
seletor: escolher os leads a dedo no passo Destinatários **não** fura a trava.
A cópia de uma campanha não herda a opção — incluir lead é decisão de um envio.

**Como ligar uma origem:**
`npx tsx scripts/criar-origem-webhook.ts make-leads "Make — Leads do site"`
— mostra URL e token UMA vez (o banco guarda só o hash). Um `GET` na mesma URL
com o token confere a configuração sem criar lead. O `mapping` da origem muda
o formato aceito **sem deploy**.

### A correção que a fase A obrigou (importante)

`subscribed = false` significava duas coisas — "pediu para sair" e "nunca deu
aceite" — e o motor das automações parava o percurso nas duas. Resultado:
nenhum lead novo podia ser nutrido, que é o motivo de receber lead.

Agora `contacts.email_opt_out_at` marca a supressão de verdade (descadastro,
devolução definitiva, reclamação de spam):

| Estado | Automação | E-mail |
|---|---|---|
| liberado | roda | envia |
| sem aceite | **roda** | **não envia** |
| suprimido (`email_opt_out_at`) | **para** | não envia |

A guarda de consentimento passou a viver no **passo de envio de e-mail**
(`lib/automations/envios.ts`) — antes quem barrava era a regra de parada do
motor, então afrouxá-la sem isso mandaria e-mail para quem nunca consentiu.

**Decisão revista:** o padrão do sistema é **liberar**; a origem bloqueia com
`"consentimento": false` nos defaults.

**Fora de propósito:** corpo com JSON quebrado responde 400 mas não é
registrado em `webhook_deliveries` — não dá para guardar como jsonb o que não
é JSON. Se quiser rastreabilidade total, guardar o texto cru num campo à parte.

---


---

## 1. As definições do usuário (03/08/2026)

1. Leads ficam numa **lista separada**; só essa lista aparece na área de gestão.
2. Contatos de lead ganham **campos novos**, principalmente de **origem** —
   UTMs, para saber se veio do Instagram, Facebook, Google Search, Google Ads.
3. A área de gestão é onde vive o **Lead Score**, que analisa todos os pontos
   de contato possíveis: abertura de e-mail, acesso ao site, eventos no site,
   Instagram etc.

Isso resolve a dúvida do plano anterior: **lead é contato**, e a separação é
feita pela **lista** — que já existe, já filtra campanha e já é entendida pela
equipe. Sem tabela paralela, sem identidade duplicada.

---

## 2. O Make: o que a integração realmente exige

O link enviado (`developers.make.com/api-documentation`) é a **API de gestão do
Make** — cria e roda cenários. **Não precisamos dela.** O caminho é o inverso:
o cenário usa o módulo **HTTP** para fazer POST na nossa URL.

Sem token do Make para guardar, sem integração para manter — e o mesmo endpoint
serve para Typeform, RD Station, formulário do site, n8n ou Zapier.

| | Comportamento | Consequência |
|---|---|---|
| Cabeçalhos | o módulo HTTP envia os personalizados | token no cabeçalho basta |
| Repetição | **não repete sozinho**; é configurada no cenário | cenário rodado de novo manda o lead duas vezes — **idempotência é problema nosso** |
| Tempo limite | 1–300s (padrão 40s) | dá para responder de forma síncrona, com resultado real |

---

## 3. Modelo de dados

### Campos novos em `contacts`

```
-- Estágio: NULL = não é lead (parceiro/contato comum)
stage            'novo' | 'contatado' | 'qualificado' | 'convertido' | 'perdido'
ownerUserId      responsável pelo acompanhamento

-- Origem do PRIMEIRO contato (aquisição) — não muda depois
sourceChannel    'instagram' | 'facebook' | 'google_ads' | 'google_search' | …
utmSource, utmMedium, utmCampaign, utmContent, utmTerm
landingPage      URL onde converteu
referrer
sourceDetail     nome do cenário/formulário que enviou
acquiredAt

-- Pontuação
leadScore        integer, calculado (ver seção 6)
leadScoreBand    'frio' | 'morno' | 'quente'
leadScoreAt
```

### Primeiro toque, e não último

A origem é gravada **uma vez**, na entrada, e não é sobrescrita. Um lead que
chega pelo Instagram e volta seis meses depois por uma busca no Google continua
sendo "veio do Instagram" — é isso que responde "qual canal traz lead".

As visitas seguintes ficam registradas como **pontos de contato** (seção 6), que
é onde o histórico multicanal aparece sem apagar a aquisição.

> Se o time quiser também o último toque, é um segundo conjunto de campos
> (`lastUtm*`). Não recomendo começar por aí: dobra o custo de manutenção antes
> de existir pergunta que precise disso.

### Tabelas novas

```
webhook_sources        origens que podem nos chamar
  id, name, slug, tokenHash, secret (HMAC, opcional),
  mapping jsonb, defaults jsonb, active, createdAt, lastSeenAt

webhook_deliveries     tudo que chegou (auditoria e reprocessamento)
  id, sourceId, payload jsonb, status, resultado jsonb, erro,
  createdAt                       -- expurgo automático em 90 dias

lead_score_rules       o modelo de pontuação, editável na tela
  id, eventType, condition jsonb, points, active, description
```

---

## 4. Entrada por webhook

```
POST /api/webhooks/entrada/{slug}
Authorization: Bearer <token da origem>
```

Um `slug` por origem: dá para revogar uma sem derrubar as outras e para saber
de onde cada lead veio sem adivinhar.

### Mapeamento por origem (sem deploy para cada nova)

Mesmo conceito da importação de CSV, que a equipe já usa:

```jsonc
// mapping — de onde tirar cada campo (aceita caminho com ponto)
{
  "name":  "data.nome",
  "email": "data.email",
  "phone": "data.telefone",
  "utmSource":   "data.utm_source",
  "utmMedium":   "data.utm_medium",
  "utmCampaign": "data.utm_campaign",
  "landingPage": "data.pagina"
}

// defaults — o que aplicar quando não vier no payload
{ "tags": ["lead"], "stage": "novo", "listId": "<uuid da lista Leads>",
  "consentimento": false }
```

### O que acontece a cada chamada

```
1. valida o token da origem              → 401
2. valida o tamanho do corpo             → 413
3. grava a entrega crua                  → webhook_deliveries
4. aplica o mapeamento
5. valida e normaliza (e-mail, telefone E.164)  → 422 com o motivo
6. procura contato por e-mail/telefone   → cria ou atualiza
7. aplica lista, tags, estágio e ORIGEM (só se for contato novo)
8. emite os eventos                      → contact_created / tag_added
9. responde 200 dizendo o que fez
```

O passo 8 é o que faz o lead **cair direto numa automação de nutrição** — o
motor já está em produção, nada novo a construir.

Resposta útil para quem depura no Make:

```jsonc
{ "ok": true,  "acao": "criado",     "contactId": "…", "leadScore": 10 }
{ "ok": true,  "acao": "atualizado", "contactId": "…" }
{ "ok": true,  "acao": "ignorado",   "motivo": "entrega repetida" }
{ "ok": false, "erro": "e-mail inválido", "campo": "data.email" }
```

### Idempotência

O Make não repete sozinho, **mas o cenário pode ser rodado de novo** — e isso
acontece muito. Três defesas:

1. **Identidade**: e-mail (ou telefone) já existente vira atualização, nunca
   contato novo. Resolve a maioria dos casos sozinho.
2. **Chave externa**: se a origem mandar `externalId`, a repetição é ignorada
   explicitamente.
3. **Janela curta**: corpo idêntico da mesma origem em poucos minutos responde
   `ignorado` — contém cenário em laço.

---

## 5. As três travas contra disparo acidental ✅ FEITAS

Leads e parceiros na mesma tabela criam um perigo concreto: montar uma campanha,
deixar "todas as listas" e **disparar para os leads sem querer**. Obrigatórias:

1. Lead entra **só** na lista "Leads", nunca nas listas de parceiros.
2. ~~O seletor de destinatários exclui a lista de leads por padrão, com opção
   explícita para incluí-la.~~ **Revisto em 04/08/2026: não há opção.** Campanha
   nunca alcança lead (ver ESTADO ATUAL).
3. A tela de Contatos ganha filtro visível de estágio.

Ver o resumo da implementação no ESTADO ATUAL, no topo. Duas decisões que só
apareceram ao construir:

- a trava 2 vale por **contato** (`stage`), não por lista — então ela também
  pega o lead escolhido a dedo no passo Destinatários, que era o furo óbvio;
- o `stage` é a definição de "quem é lead" justamente porque um PARCEIRO que
  preenche um formulário entra na lista de leads mas mantém `stage` nulo: pela
  lista, ele sumiria calado das campanhas de parceiro.

---

## 6. Lead Score

### 6.1 O que dá para medir de verdade

Esta é a parte que precisa de honestidade antes de virar expectativa:

| Ponto de contato | Dá? | Como |
|---|---|---|
| Abertura de e-mail | ✅ **já capturado** | `contact_events.email_opened` |
| Clique em e-mail | ✅ **já capturado** | `email_clicked` |
| Resposta no WhatsApp | ✅ **já capturado** | `whatsapp_replied` |
| Entrada como lead | ✅ **já capturado** | `contact_created` |
| Descadastro | ✅ **já capturado** | serve como pontuação NEGATIVA |
| Origem do anúncio | ✅ na entrada | UTMs (seção 3) |
| Visita ao site | ⚠️ **exige trabalho** | script no site + identificação (6.4) |
| Evento no site (preço, demo, formulário) | ⚠️ mesmo mecanismo | evento nomeado pelo script |
| **Visita ao Instagram** | ❌ **impossível por pessoa** | ver abaixo |
| Clique em link nosso no Instagram/Facebook | ✅ **fase E.3** | `fonte` no `site_visited` e no `contact_created` (UTM, senão referrer) |

**Sobre o Instagram:** nenhuma plataforma entrega "o lead Fulano visitou nosso
perfil" — o Instagram não expõe isso, para ninguém. O que existe de real é:

- **clique em link nosso** (link da bio passando pelo nosso redirecionador) → vira ponto de contato identificado;
- **origem por UTM** (`utm_source=instagram`) → aquisição, já contemplada — e,
  desde a fase E.3, também a **visita** ao site com UTM ou referrer da rede;
- **DM ou comentário**, se um cenário do Make empurrar esses eventos para o nosso webhook.

Vale dizer isso ao time antes de prometerem "rastreamento de Instagram" a
alguém. O mesmo vale para Facebook.

### 6.2 O modelo de pontuação

Regras editáveis na tela, não no código:

| Evento | Pontos sugeridos |
|---|---|
| Entrou como lead | +10 |
| Abriu e-mail | +2 |
| Clicou em e-mail | +5 |
| Respondeu no WhatsApp | +15 |
| Visitou o site | +3 |
| Visitou o site vindo do Instagram / Facebook (E.3) | curinga + 3 (6 no plano; 13 em produção) |
| Entrou como lead pelo Instagram / Facebook (E.3) | curinga + 5 (15) |
| Viu a página de preços | +10 |
| Pediu demonstração | +25 |
| Descadastrou | −30 |

### 6.3 Decaimento — sem isso o modelo apodrece

Sem decaimento, todo lead antigo vira "quente" e a pontuação perde sentido: quem
abriu dez e-mails há um ano fica na frente de quem pediu demonstração ontem.

Cada evento vale menos com o tempo, por **meia-vida** (sugestão: 30 dias):

```
pontos_hoje = pontos_da_regra × 0,5 ^ (idade_em_dias / 30)
```

Um clique de hoje vale 5; o mesmo clique de 30 dias atrás vale 2,5; de 60 dias,
1,25. A pontuação passa a refletir **interesse atual**, que é a pergunta real.

### 6.4 Como recalcular

A pontuação é **derivada**, nunca incrementada às cegas — assim mudar uma regra
vale para o histórico inteiro, e não só dali para a frente.

- **Por contato**, quando chegam eventos novos (o motor de automações já varre
  `contact_events` a cada 10s — é o lugar natural).
- **Passagem noturna** em toda a lista de leads, para aplicar o decaimento
  mesmo em quem não teve evento novo.

Com ~1.458 contatos e dezenas de eventos cada, o custo é irrelevante.

### 6.5 Faixas e o que elas disparam

`frio < 20 · morno 20–49 · quente ≥ 50` (configurável).

Mudança de faixa vira **evento** (`lead_score_changed`), que é gatilho de
automação. É aqui que o modelo deixa de ser um número bonito e vira operação:
*"quando o lead virar quente, avise o vendedor por WhatsApp e mude o estágio
para qualificado"* — tudo com o motor que já existe.

---

## 7. Rastreio do site (a parte difícil) ✅ FEITA

O problema não é registrar a visita; é **saber de quem ela é**. O site
(`avantejuntos.com.br`) e o sistema (`campanhas.avantetools.com.br`) são
domínios diferentes, e cookie de terceiro não existe mais.

### 7.0 O que foi construído, e as decisões que o plano não previa

**Configuração obrigatória (sem ela o rastreio é inerte, de propósito):**
`SITE_TRACK_ORIGINS` no `.env.local` do VPS, com as origens exatas do site.
Lista vazia = nada é rastreado e nenhum token é gerado. Opcional:
`TRACK_SECRET` (ver abaixo).

| Peça | Onde |
|---|---|
| Token assinado | `lib/track/token.ts` |
| Regras puras (allowlist, normalização, saneamento) | `lib/track/site.ts` |
| Script entregue ao site | `lib/track/script.ts` → `/api/track/site.js` |
| Endpoint de entrada | `app/api/track/site/route.ts` |
| Tela de diagnóstico e configuração | `/leads/rastreio` |
| Conferência sem banco | `npx tsx scripts/testar-track-site.ts` |

**1. Chave DERIVADA, não o `JWT_SECRET`.** Sessão (`lib/session.ts`) e
descadastro (`lib/jwt.ts`) assinam com o mesmo `JWT_SECRET` e se distinguem só
pela claim `purpose`. Um token de rastreio assinado com aquela chave — morando
no `localStorage` de um site que não controlamos — estaria a um descuido de
virar token de sessão. Aqui a chave sai de um HKDF sobre o `JWT_SECRET`, com
rótulo próprio: a confusão deixa de ser possível **por construção**. Derivar em
vez de exigir uma variável nova evita o modo de falha mais bobo (subir sem a
env e derrubar a rota); definir `TRACK_SECRET` depois passa a valer e desacopla
a rotação. Conferido: token de descadastro e de sessão são **recusados** pelo
endpoint.

**2. Allowlist de domínio no `?av=`.** `/api/track/click` redireciona para
qualquer http(s) — é o comportamento dele desde sempre. Anexar o token sem
filtrar o destino mandaria a identidade do lead para qualquer site linkado numa
campanha, e o dono daquele site passaria a poder escrever na ficha dele. O
token só é anexado para as origens configuradas.

**3. O que é guardado de cada visita: `path`, `titulo`, `refHost`, `sessao`**
— e, desde a fase E.3, `utm` (as cinco chaves, saneadas) e `fonte`. Nunca a
URL completa — ela contém o nosso próprio `?av=`, e gravá-la colocaria um token
que identifica o contato dentro de um evento que a ficha do lead mostra na
tela. Do referrer, só o host.

**4. Uma visita por SESSÃO, não por página.** Índice único parcial em
`contact_events`. Sem isso, quem abre 20 páginas ganharia 20× os pontos e
passaria na frente de quem pediu demonstração — o modelo se corromperia
sozinho. O índice protege o caso acidental (beacon repetido, recarga); contra
quem varia a sessão de propósito, o que responde é o teto por contato.

**5. `lead_score_rules` ganhou `condition` e perdeu o `UNIQUE`.** "Viu preços"
(+10) e "pediu demonstração" (+25) são o **mesmo** `site_event` com pesos
diferentes. Junto veio a correção de um defeito que a fase C tinha deixado:
`calcularConta` montava as regras num `Map` por `eventType`, e `new Map()` com
chave repetida guarda **silenciosamente a última** — a segunda regra sumiria da
conta sem erro, sem log e sem sintoma, deixando só um número errado.

**6. O mapa caminho → evento vive no SERVIDOR** (`site_event_rules`, editável
em `/leads/rastreio`). O endpoint precisa validar o nome contra lista fechada de
qualquer jeito — o script é código do cliente, e um POST forjado manda o nome
que quiser. E **visitar** uma página de intenção gera o evento nomeado: no
plano, "viu a página de preços" é uma visita a `/planos`, não um clique.

**7. Limites falham FECHADOS nesta rota**, invertendo a postura do
`lib/rate-limit.ts` (que é fail-open por ser ferramenta interna). Perder evento
de analytics não custa nada; deixar a enxurrada chegar no Postgres custa o pool
de conexões que a interface logada divide com ela.

**8. A resposta não é um oráculo.** Token inválido, expirado e contato
suprimido respondem a mesma coisa (`{esquecer:true}`), e nada da base sai da
rota — nem nome, nem e-mail, nem "este token é válido".

**9. Eventos de site NÃO entram em `AUTOMATION_TRIGGER_TYPES` nesta fase.**
Gatilho ligado a endpoint público dispara passo de envio, e passo de envio custa
dinheiro real. Duas semanas de dados antes de considerar.

### 7.1 Consentimento — e o modo de falha mais provável da fase

O script é **inerte por padrão**: lê o `av` para a memória, limpa a URL e
enfileira, mas **não persiste nem envia nada** até o site chamar
`av('consentimento', true)`. GPC e DNT bloqueiam mesmo com o aceite. Um "não"
explícito para de coletar até para a memória.

**Isto exige duas coisas de fora do código, e sem elas a fase entrega zero:**

1. O banner de cookies do site precisa chamar `av('consentimento', true)` **em
   toda página**, não só no clique do aceite. O script não guarda a decisão de
   propósito — quem manda no consentimento é o banner, e guardar por conta
   própria faria uma revogação feita lá fora não chegar aqui.
2. O aviso de privacidade do site precisa descrever rastreio de pessoa
   **identificada** (não há fase anônima: o `av` identifica desde o primeiro
   hit), e a base legal é decisão de quem responde pelo jurídico.

Por isso `/leads/rastreio` mostra **"última visita recebida"** e as recusas com
motivo: sem isso, "não aparece lead nenhum" é indistinguível de "está tudo
certo e ninguém visitou", e a fase morre parecendo defeito nosso.

### 7.2 Limites que continuam de pé

- **É identificação de NAVEGADOR, não de pessoa.** Link encaminhado, máquina
  compartilhada. Por isso a visita vale pouco (+3) e nunca serve como prova de
  identidade ou de consentimento.
- **Robô com token legítimo.** Scanner corporativo de e-mail segue o link e
  chega ao site com um `av` válido. Vale notar que isso **já acontece hoje** com
  `email_clicked` — a fase E herda o defeito, não o cria.
- **Limpar o navegador apaga a identificação.** Vale para qualquer ferramenta
  do mercado, inclusive as pagas.
- **A tag pode sumir num tema novo do site** e ninguém perceber por meses. O
  "última visita" é o único alarme, e ele é passivo.

### O mecanismo

```
1. O lead clica num link do nosso e-mail
2. /api/track/click já monta a URL de destino — passa a acrescentar ?av=<token>
3. O script no site lê o `av`, guarda no armazenamento LOCAL do site
   (primeira parte, sem cookie de terceiro)
4. A cada página/evento, o script chama POST /api/track/site com o token
5. O endpoint valida o token → identifica o contato → emite o evento
```

O token é assinado e opaco, no mesmo esquema do link de descadastro
(`lib/jwt.ts`), então não expõe e-mail nem id na URL.

### Os limites, ditos com clareza

- Só é identificado quem **chegou por um link nosso** ou **preencheu um
  formulário**. Quem digita o endereço direto é anônimo até se identificar —
  isso vale para qualquer ferramenta do mercado, inclusive as pagas.
- Limpar o navegador apaga a identificação.
- Exige **colocar um script no site** — é dependência de outra equipe/acesso, e
  por isso está numa fase separada, depois de o score já entregar valor.

---

## 8. A área de gestão de leads

Tela `/leads`, restrita à lista de leads:

- **Lista** com busca e filtros por estágio, **origem/UTM**, faixa de pontuação
  e responsável. Ordenação e paginação reaproveitam o componente do relatório
  de campanha, que já está pronto.
- **Ficha do lead**: dados, origem completa, **linha do tempo dos pontos de
  contato** (de `contact_events`), pontuação com a conta aberta — *por que* ele
  tem 47 pontos — e as automações em que está.
- **Ações**: mudar estágio, atribuir responsável, adicionar tag (dispara
  automação), converter em parceiro (limpa o estágio, move de lista).
- **Painel**: entradas por dia, **por canal de origem** (a pergunta que motivou
  as UTMs), conversão por estágio e distribuição das faixas.

A mudança de estágio também vira evento (`lead_stage_changed`), utilizável como
gatilho.

---

## 9. Segurança e LGPD

| Risco | Tratamento |
|---|---|
| Token vazado | um por origem, revogável, guardado como hash |
| Enxurrada de chamadas | limite por origem (`lib/rate-limit.ts` já existe) |
| Corpo gigante | teto de tamanho → 413 |
| Injeção pelo payload | tudo validado e normalizado; cru só no registro de auditoria |
| Token de rastreio reaproveitado | assinado, ligado ao contato, revogável no descadastro |
| SSRF no webhook de saída | ✅ allowlist + bloqueio por IP + sem redirecionamento (ver 10.1) |

**Consentimento.** Um formulário preenchido **não** é, juridicamente, alguém que
aceitou receber marketing. O `defaults` de cada origem declara explicitamente se
aquele canal capta consentimento, e o padrão é **não presumir**: o lead entra,
é pontuado e aparece na gestão, mas **não recebe campanha** até haver opt-in.

**Rastreio do site.** Acompanhar pessoa identificada exige aviso no site e base
legal. O script deve respeitar o banner de consentimento — e, sem consentimento,
não enviar evento nenhum.

---

## 9.1 O webhook de SAÍDA (fase F)

Passo "Webhook" nas automações: avisa Make/CRM sobre um lead. A direção do
perigo aqui é o inverso da entrada — o risco não é o que chega, é o SERVIDOR
fazer a requisição. Uma URL digitada numa tela que o servidor obedece cegamente
é um SSRF, e a rede interna do Docker (Postgres, Redis) e o serviço de
metadados da nuvem estão a um nome de host de distância.

**Configuração:** `WEBHOOK_SAIDA_HOSTS` no `.env.local` do VPS. Vazia = nenhum
webhook sai. Opcional: `WEBHOOK_SAIDA_SECRET` (sem ela, a chave da assinatura é
derivada do `JWT_SECRET`, como no rastreio).

Três camadas, nenhuma suficiente sozinha (`lib/automations/webhook-saida.ts`):

1. **Allowlist de host.** Igualdade ou subdomínio — `endsWith` puro deixaria
   `make.com.evil.com` passar por `make.com`.
2. **Bloqueio por IP após resolver o DNS.** Cobre o host permitido que um dia
   passe a apontar para dentro, e o domínio próprio apontado para 127.0.0.1.
   Inclui `169.254.169.254`, que é de onde se leem credenciais da máquina.
3. **Sem seguir redirecionamento.** É o furo clássico: a primeira requisição vai
   para o destino permitido, e a segunda para onde ele mandar. Conferido: um 302
   para o endereço de metadados é recusado e o destino do desvio não é chamado.

Só `https`, sem usuário/senha na URL, 5s de timeout, 2 tentativas (4xx não
repete — erro de configuração não melhora com retentativa), e a resposta é lida
com teto e descartada.

**O destino é validado a cada execução**, não só ao salvar o passo: o DNS e a
allowlist do servidor podem ter mudado desde então.

**A chamada é síncrona**, diferente dos passos de envio. O valor de um aviso
está em chegar agora, e o resultado precisa aparecer no relatório da automação
— webhook que falha calado é pior que webhook nenhum, porque cria a impressão
de que o CRM foi avisado. Falha derruba o percurso, com o motivo no log do
passo. No log vai o HOST, nunca a URL inteira: caminhos de webhook do Make
carregam a chave da integração.

**O corpo é contrato**, não detalhe de implementação — quem monta o cenário casa
os campos uma vez. Vai o evento (nome dado ao passo), os dados do contato
(estágio, tags, pontuação, faixa, origem) e **o consentimento de e-mail e
WhatsApp**: mandar o contato sem isso é convidar o outro sistema a falar com
quem não pode. Assinado em `X-Avante-Assinatura`, para o destino confirmar a
origem.

**Risco que sobra:** DNS rebinding. Validamos o endereço ao resolver, e a
conexão resolve de novo — uma janela estreita entre as duas. Fechá-la exigiria
fixar o IP validado na conexão, o que quebra SNI e validação de certificado em
https. Como a allowlist é o controle principal e só quem tem acesso ao sistema
configura a URL, é desproporcional; fica registrado.

`npx tsx scripts/testar-webhook-saida.ts` confere as três camadas sem banco.

## 10. Fases

| Fase | Entrega | Tamanho |
|---|---|---|
| **A** | Endpoint + `webhook_sources` + `webhook_deliveries` + mapeamento + UTMs. Origem cadastrada por script | média ✅ |
| **B** | Campos de lead, lista própria e as três travas da seção 5 | pequena ✅ |
| **D** | Área de Leads + cadastro de origens pela tela (feita ANTES da C, a pedido) | a maior ✅ |
| **C** | Lead Score sobre o que já é capturado + regras + decaimento + faixas | média ✅ |
| **C** | **Lead Score sobre o que já é capturado** (e-mail, WhatsApp, entrada) + regras + decaimento + faixas | média |
| **D** | Tela `/leads` + cadastro de origens + painel por canal | **a maior** |
| **E** | Rastreio do site (script + identificação) — amplia a pontuação | média, com dependência externa ✅ |
| **E.3** | A rede que trouxe a pessoa: UTM/referrer → `fonte` → regras por Instagram/Facebook | pequena ✅ |
| **E.3 / 1.5** | O primeiro toque do site preenche a origem que o formulário não trouxe; backfill da fonte nas visitas antigas | pequena ✅ |
| **F** | Passo `webhook` de saída (avisa o Make/CRM) | pequena ✅ |

**A ordem importa.** A fase C vem **antes** do rastreio do site de propósito: o
score já nasce útil com abertura, clique, resposta e origem — sinais que o
sistema **já captura hoje**. Esperar o script do site para só então ter
pontuação seria travar meses de valor numa dependência de outra equipe.

Sugiro fechar **A + B** e ligar um cenário do Make de verdade antes de seguir:
com lead entrando, o formato dos dados deixa de ser suposição.

> As automações (fases 0 a 5) estão **todas em produção** — nada bloqueando
> esta frente.

---

## 11. Decisões tomadas (03/08/2026)

**1. Consentimento na entrada: o lead NÃO recebe campanha até alguém liberar.**
Formulário preenchido não é aceite de marketing. O lead entra, é pontuado e
aparece na gestão, mas fica `subscribed = false` até uma ação explícita —
converter, ou marcar o opt-in na ficha. É o padrão seguro para LGPD e protege
a reputação de envio.

**2. Script no site: viável.** Há acesso a `avantejuntos.com.br`, então a fase
E entra no plano de verdade e o score vai poder incluir visita e eventos do
site, não só os canais próprios.

**3. Demais parâmetros seguem a recomendação deste documento** — todos são
dados, editáveis na tela depois, sem deploy:
- estágios: `novo → contatado → qualificado → convertido/perdido` — **superado
  em 05/08/2026**: viraram as ETAPAS do funil do Pipedrive, cadastráveis na
  tela. Ver "Qualificação e etapa" no ESTADO ATUAL;
- pontuação: a tabela da seção 6.2;
- meia-vida do decaimento: 30 dias;
- responsável: campo existe, atribuição opcional (balcão comum por padrão).

O time vai querer mexer nos pontos depois de ver o score rodando com dados
reais — é esperado, e é por isso que as regras vivem em tabela.

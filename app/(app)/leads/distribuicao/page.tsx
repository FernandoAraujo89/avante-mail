"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowRight } from "lucide-react";

import { PageHeader } from "@/components/page-header";
import { Paginacao, usePaginacao } from "@/components/paginacao";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatDateTime, formatInt } from "@/lib/format";

interface ListaRef {
  id: string;
  name: string;
}

interface Linha {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  company: string | null;
  ganhos: { etapa: string; funil: string }[];
  listasHoje: ListaRef[];
  entrar: ListaRef[];
  sair: ListaRef[];
  corrigirEtapa: { de: string; para: string } | null;
  automacoesEmAndamento: number;
}

interface Conferencia {
  configurada: boolean;
  mapa: { slug: string; etapa: string; funis: string[]; lista: string }[];
  conferidos: number;
  linhas: Linha[];
  porLista: { id: string; name: string; entram: number; saem: number }[];
  /** Desde quando a sincronização acerta as listas sozinha; null = desligado. */
  automaticoDesde: string | null;
}

interface Resultado {
  contatos: number;
  entradas: number;
  saidas: number;
  etapasCorrigidas: number;
  percursosEncerrados: number;
}

const plural = (n: number, um: string, varios: string) => (n === 1 ? um : varios);

/**
 * Ganhos por funil: confere, pelos negócios ganhos no CRM, se cada parceiro ou
 * cliente está na lista do funil que ganhou, e redistribui quem não está.
 *
 * A conversão de quem ganha DAQUI PARA A FRENTE já cai na lista certa (etapa
 * de ganho por funil, em /leads/etapas). Esta tela arruma quem foi convertido
 * antes disso. Com o acerto automático ligado, a sincronização com o CRM faz
 * isso sozinha a cada passada; desligado (o padrão), é alguém que aplica aqui.
 */
export default function DistribuicaoPage() {
  const [dados, setDados] = useState<Conferencia | null>(null);
  const [erro, setErro] = useState("");
  const [aviso, setAviso] = useState("");
  const [marcados, setMarcados] = useState<Set<string>>(new Set());
  const [confirmar, setConfirmar] = useState(false);
  const [confirmarAutomatico, setConfirmarAutomatico] = useState<"ligar" | "desligar" | null>(null);
  const [salvando, setSalvando] = useState(false);

  const carregar = useCallback(async () => {
    try {
      setErro("");
      const res = await fetch("/api/leads/distribuicao");
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Erro ao conferir as listas.");
      setDados(json);
      // De início, todos marcados: o caso comum é aplicar a conferência
      // inteira, e desmarcar é a exceção.
      setMarcados(new Set((json as Conferencia).linhas.map((l) => l.id)));
    } catch (err) {
      setErro(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    carregar();
  }, [carregar]);

  const linhas = useMemo(() => dados?.linhas ?? [], [dados]);
  const { itensDaPagina, ancora, paginacao } = usePaginacao(linhas, {
    chave: "ganhos-por-funil",
  });

  const escolhidas = linhas.filter((l) => marcados.has(l.id));
  const saindo = escolhidas.filter((l) => l.sair.length > 0).length;
  const comAutomacao = escolhidas.filter(
    (l) => l.sair.length > 0 && l.automacoesEmAndamento > 0
  ).length;
  const todosMarcados = linhas.length > 0 && escolhidas.length === linhas.length;

  function alternar(id: string) {
    setMarcados((atual) => {
      const novo = new Set(atual);
      if (novo.has(id)) novo.delete(id);
      else novo.add(id);
      return novo;
    });
  }

  async function aplicar() {
    setSalvando(true);
    setErro("");
    setAviso("");
    try {
      const res = await fetch("/api/leads/distribuicao", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: escolhidas.map((l) => l.id) }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Erro ao redistribuir.");
      const conferencia = json.conferencia as Conferencia;
      setDados(conferencia);
      setMarcados(new Set(conferencia.linhas.map((l) => l.id)));
      setAviso(resumoDoAcerto(json.resultado as Resultado));
    } catch (err) {
      setErro(err instanceof Error ? err.message : String(err));
    } finally {
      setSalvando(false);
      setConfirmar(false);
    }
  }

  function resumoDoAcerto(r: Resultado): string {
    return (
      `${formatInt(r.contatos)} ${plural(r.contatos, "contato acertado", "contatos acertados")}: ` +
      `${formatInt(r.entradas)} ${plural(r.entradas, "entrada", "entradas")} em lista, ` +
      `${formatInt(r.saidas)} ${plural(r.saidas, "saída", "saídas")}, ` +
      `${formatInt(r.etapasCorrigidas)} ${plural(r.etapasCorrigidas, "ganho corrigido", "ganhos corrigidos")} na linha do tempo` +
      (r.percursosEncerrados > 0
        ? ` e ${formatInt(r.percursosEncerrados)} ${plural(r.percursosEncerrados, "automação encerrada", "automações encerradas")}.`
        : ".")
    );
  }

  async function alternarAutomatico(ligar: boolean) {
    setSalvando(true);
    setErro("");
    setAviso("");
    try {
      const res = await fetch("/api/leads/distribuicao", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ automatico: ligar }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Erro ao mudar o acerto automático.");
      const conferencia = json.conferencia as Conferencia;
      setDados(conferencia);
      setMarcados(new Set(conferencia.linhas.map((l) => l.id)));
      const r = json.resultado as Resultado | null;
      setAviso(
        !ligar
          ? "Acerto automático desligado. As listas ficam como estão."
          : r && r.contatos > 0
            ? `Acerto automático ligado. ${resumoDoAcerto(r)}`
            : "Acerto automático ligado. Todos já estavam na lista certa."
      );
    } catch (err) {
      setErro(err instanceof Error ? err.message : String(err));
    } finally {
      setSalvando(false);
      setConfirmarAutomatico(null);
    }
  }

  const automatico = Boolean(dados?.automaticoDesde);

  return (
    <>
      <Button variant="ghost" size="sm" asChild className="-ml-2 mb-4">
        <Link href="/leads">
          <ArrowLeft />
          Voltar para leads
        </Link>
      </Button>

      <PageHeader
        title="Ganhos por funil"
        description="Confere, pelos negócios ganhos no CRM (NRG Hub), se cada parceiro ou cliente está na lista do funil que ganhou."
      />

      {erro ? (
        <div className="mb-4 rounded-lg border border-destructive/40 bg-destructive/10 px-4 py-3 text-sm text-destructive-hover">
          {erro}
        </div>
      ) : null}

      {aviso ? (
        <div className="mb-4 rounded-lg border border-success-dark/30 bg-success-light/20 px-4 py-3 text-sm text-success-dark">
          {aviso}
        </div>
      ) : null}

      <Card className="mb-6">
        <CardContent className="grid gap-3 py-4 text-sm">
          {dados === null ? (
            <p className="text-muted-foreground">Carregando...</p>
          ) : !dados.configurada ? (
            <>
              <p className="font-medium">Falta definir o ganho de cada funil</p>
              <p className="text-muted-foreground">
                Em{" "}
                <Link href="/leads/etapas" className="underline">
                  Etapas do funil
                </Link>
                , abra o lápis de cada etapa de ganho (Virou parceiro WL, Virou
                parceiro Indicador, Virou cliente final), marque os funis do CRM
                em que o negócio ganho cai nela e escolha a lista em que o
                contato entra. Enquanto nenhuma etapa tiver funil e lista, todo
                ganho continua caindo na etapa de compra, como antes, e não há o
                que conferir aqui.
              </p>
            </>
          ) : (
            <>
              <p className="font-medium">Como cada ganho é distribuído</p>
              <ul className="grid gap-1.5">
                {dados.mapa.map((m) => (
                  <li key={m.slug} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-muted-foreground">
                      Ganho em {m.funis.join(" ou ")}
                    </span>
                    <ArrowRight className="size-3.5 text-muted-foreground" />
                    <span className="font-medium">{m.etapa}</span>
                    <ArrowRight className="size-3.5 text-muted-foreground" />
                    <Badge variant="info">{m.lista}</Badge>
                  </li>
                ))}
              </ul>
              <p className="text-muted-foreground">
                {formatInt(dados.conferidos)}{" "}
                {plural(
                  dados.conferidos,
                  "parceiro ou cliente tem",
                  "parceiros e clientes têm"
                )}{" "}
                negócio ganho nesses funis.{" "}
                {linhas.length === 0
                  ? "Todos estão na lista certa."
                  : `${formatInt(linhas.length)} ${plural(linhas.length, "precisa", "precisam")} de acerto.`}{" "}
                Quem não tem negócio ganho no CRM não entra na conferência e fica
                onde está. Quem ganha daqui para a frente já entra direto na
                lista do funil.
              </p>
              {dados.porLista.some((l) => l.entram > 0 || l.saem > 0) ? (
                <ul className="flex flex-wrap gap-x-6 gap-y-1 text-muted-foreground">
                  {dados.porLista.map((l) => (
                    <li key={l.id}>
                      <span className="font-medium text-foreground">{l.name}</span>:{" "}
                      {formatInt(l.entram)} {plural(l.entram, "entra", "entram")},{" "}
                      {formatInt(l.saem)} {plural(l.saem, "sai", "saem")}
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          )}
        </CardContent>
      </Card>

      {dados?.configurada ? (
        <Card className="mb-6">
          <CardContent className="flex flex-wrap items-start justify-between gap-4 py-4 text-sm">
            <div className="grid max-w-3xl gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">Acerto automático</span>
                {automatico ? (
                  <Badge variant="success">Ligado</Badge>
                ) : (
                  <Badge variant="secondary">Desligado</Badge>
                )}
              </div>
              {automatico ? (
                <p className="text-muted-foreground">
                  Ligado desde {formatDateTime(dados.automaticoDesde)}. A cada
                  sincronização com o CRM (de 5 em 5 minutos) o sistema confere
                  o funil em que cada parceiro ou cliente ganhou e o deixa na
                  lista daquele funil. Quem aparecer na tabela abaixo é acertado
                  na próxima passada.
                </p>
              ) : (
                <p className="text-muted-foreground">
                  Desligado, o sistema só aponta quem está na lista errada e
                  alguém aplica aqui. Ligado, a sincronização com o CRM acerta
                  sozinha, de 5 em 5 minutos, e as listas seguem o que o CRM
                  diz.
                </p>
              )}
              <p className="text-xs text-muted-foreground">
                Com o acerto ligado, o CRM manda: colocar à mão um cliente final
                na lista de parceiros não dura até a próxima passada. Para ele
                ficar nas duas, o negócio ganho precisa existir nos dois funis.
              </p>
            </div>
            {automatico ? (
              <Button
                variant="outline"
                onClick={() => setConfirmarAutomatico("desligar")}
                disabled={salvando}
              >
                Desligar
              </Button>
            ) : (
              <Button onClick={() => setConfirmarAutomatico("ligar")} disabled={salvando}>
                Ligar o acerto automático
              </Button>
            )}
          </CardContent>
        </Card>
      ) : null}

      {dados?.configurada && linhas.length > 0 ? (
        <>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted-foreground">
              {formatInt(escolhidas.length)} de {formatInt(linhas.length)}{" "}
              {plural(linhas.length, "selecionado", "selecionados")}
            </p>
            <Button
              onClick={() => setConfirmar(true)}
              disabled={salvando || escolhidas.length === 0}
            >
              Redistribuir {formatInt(escolhidas.length)}{" "}
              {plural(escolhidas.length, "contato", "contatos")}
            </Button>
          </div>

          <Card ref={ancora}>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-10">
                    <input
                      type="checkbox"
                      className="size-4 accent-[#1D50DC]"
                      aria-label="Selecionar todos"
                      checked={todosMarcados}
                      onChange={(e) =>
                        setMarcados(
                          e.target.checked ? new Set(linhas.map((l) => l.id)) : new Set()
                        )
                      }
                    />
                  </TableHead>
                  <TableHead>Contato</TableHead>
                  <TableHead>Ganho no CRM</TableHead>
                  <TableHead>Listas hoje</TableHead>
                  <TableHead>O que muda</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {itensDaPagina.map((l) => (
                  <TableRow key={l.id}>
                    <TableCell>
                      <input
                        type="checkbox"
                        className="size-4 accent-[#1D50DC]"
                        aria-label={`Selecionar ${l.name}`}
                        checked={marcados.has(l.id)}
                        onChange={() => alternar(l.id)}
                      />
                    </TableCell>
                    <TableCell className="max-w-72">
                      <Link href={`/contacts/${l.id}`} className="font-medium hover:underline">
                        {l.name}
                      </Link>
                      <p className="mt-0.5 break-words text-xs text-muted-foreground">
                        {[l.email, l.phone, l.company].filter(Boolean).join(" · ")}
                      </p>
                    </TableCell>
                    <TableCell>
                      <div className="grid gap-1">
                        {l.ganhos.map((g, i) => (
                          <span key={i} className="text-sm">
                            {g.etapa}
                            <span className="block text-xs text-muted-foreground">
                              {g.funil}
                            </span>
                          </span>
                        ))}
                      </div>
                    </TableCell>
                    <TableCell className="max-w-56 text-sm">
                      {l.listasHoje.length > 0
                        ? l.listasHoje.map((x) => x.name).join(" · ")
                        : "Nenhuma"}
                    </TableCell>
                    <TableCell>
                      <div className="grid justify-items-start gap-1">
                        {l.entrar.map((x) => (
                          <Badge key={`e-${x.id}`} variant="success">
                            Entra em {x.name}
                          </Badge>
                        ))}
                        {l.sair.map((x) => (
                          <Badge key={`s-${x.id}`} variant="warning">
                            Sai de {x.name}
                          </Badge>
                        ))}
                        {l.corrigirEtapa ? (
                          <span className="text-xs text-muted-foreground">
                            Ganho registrado como {l.corrigirEtapa.de}, passa a{" "}
                            {l.corrigirEtapa.para}
                          </span>
                        ) : null}
                        {l.sair.length > 0 && l.automacoesEmAndamento > 0 ? (
                          <span className="text-xs text-muted-foreground">
                            {formatInt(l.automacoesEmAndamento)}{" "}
                            {plural(
                              l.automacoesEmAndamento,
                              "automação em andamento é encerrada",
                              "automações em andamento são encerradas"
                            )}
                          </span>
                        ) : null}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <Paginacao {...paginacao} className="border-t border-border px-4 py-3" />
          </Card>
        </>
      ) : null}

      <Dialog open={confirmar} onOpenChange={(aberto) => !aberto && !salvando && setConfirmar(false)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Redistribuir as listas</DialogTitle>
            <DialogDescription>
              <span className="font-medium text-foreground">
                {formatInt(escolhidas.length)}{" "}
                {plural(escolhidas.length, "contato passa", "contatos passam")}
              </span>{" "}
              para a lista do funil que ganhou no CRM.{" "}
              {saindo > 0
                ? `${formatInt(saindo)} ${plural(saindo, "sai", "saem")} de uma lista em que ${plural(saindo, "está", "estão")} hoje e ${plural(saindo, "deixa", "deixam")} de receber as campanhas dela.`
                : "Ninguém sai de lista."}
            </DialogDescription>
          </DialogHeader>
          <p className="text-xs text-muted-foreground">
            É uma correção: as automações com gatilho de entrada em lista não
            disparam para esses contatos.
            {comAutomacao > 0
              ? ` ${formatInt(comAutomacao)} ${plural(comAutomacao, "tem", "têm")} automação em andamento, que é encerrada junto com a saída da lista.`
              : ""}{" "}
            A mudança fica registrada na linha do tempo de cada contato.
          </p>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmar(false)} disabled={salvando}>
              Cancelar
            </Button>
            <Button onClick={aplicar} disabled={salvando}>
              {salvando
                ? "Redistribuindo..."
                : `Redistribuir ${formatInt(escolhidas.length)} ${plural(escolhidas.length, "contato", "contatos")}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog
        open={confirmarAutomatico !== null}
        onOpenChange={(aberto) => !aberto && !salvando && setConfirmarAutomatico(null)}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {confirmarAutomatico === "desligar"
                ? "Desligar o acerto automático"
                : "Ligar o acerto automático"}
            </DialogTitle>
            <DialogDescription>
              {confirmarAutomatico === "desligar" ? (
                "A sincronização para de acertar as listas. Ninguém volta para a lista em que estava, e quem ganhar daqui para a frente continua entrando direto na lista do funil."
              ) : linhas.length > 0 ? (
                <>
                  <span className="font-medium text-foreground">
                    {formatInt(linhas.length)}{" "}
                    {plural(linhas.length, "contato é acertado", "contatos são acertados")}
                  </span>{" "}
                  agora, e daqui para a frente a sincronização com o CRM mantém
                  cada parceiro e cliente na lista do funil que ganhou.
                </>
              ) : (
                "Todos já estão na lista certa. Daqui para a frente a sincronização com o CRM mantém cada parceiro e cliente na lista do funil que ganhou."
              )}
            </DialogDescription>
          </DialogHeader>
          {confirmarAutomatico === "ligar" ? (
            <p className="text-xs text-muted-foreground">
              É uma correção: as automações com gatilho de entrada em lista não
              disparam para quem só está sendo arrumado, e quem sai de uma lista
              tem as automações em andamento encerradas. Cada mudança fica
              registrada na linha do tempo do contato.
            </p>
          ) : null}
          <DialogFooter>
            <Button
              variant="outline"
              onClick={() => setConfirmarAutomatico(null)}
              disabled={salvando}
            >
              Cancelar
            </Button>
            <Button
              variant={confirmarAutomatico === "desligar" ? "destructive" : "default"}
              onClick={() => alternarAutomatico(confirmarAutomatico === "ligar")}
              disabled={salvando}
            >
              {salvando
                ? "Salvando..."
                : confirmarAutomatico === "desligar"
                  ? "Desligar"
                  : "Ligar e acertar agora"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

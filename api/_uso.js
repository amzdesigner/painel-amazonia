/*
 * Painel Amazônia Gráfica · USO DO BANCO (só ADM)
 *
 * GET /api/uso  (o vercel.json manda para /api/config?__uso=1; o plano grátis da Vercel aceita só 12 funções)
 *
 * Duas partes:
 *  1. "banco": lido direto do Postgres (sempre funciona): tamanho total, tamanho de cada tabela e os pedidos mais pesados.
 *  2. "neon": consumo do mês (horas de processamento, armazenamento, custo) pela API da Neon.
 *     Precisa de NEON_API_KEY e NEON_PROJECT_ID nas variáveis da Vercel. Sem elas, só a parte 1 aparece.
 */
import { exigirSessao, sqlUsuarios as sql } from "./_auth.js";

const API = "https://console.neon.tech/api/v2";
const PRECO = { cuHora: 0.106, gbMes: 0.35 };   /* plano Launch (US$) */
let cache = null;

async function neonGet(caminho) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 9000);
  try {
    const r = await fetch(API + caminho, { headers: { Authorization: "Bearer " + process.env.NEON_API_KEY, Accept: "application/json" }, signal: ctl.signal });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { const e = new Error(j.message || ("HTTP " + r.status)); e.status = r.status; throw e; }
    return j;
  } finally { clearTimeout(t); }
}

async function lerBanco() {
  const [tam] = await sql`SELECT pg_database_size(current_database())::bigint AS bytes`;
  const tabelas = await sql`
    SELECT c.relname AS nome, pg_total_relation_size(c.oid)::bigint AS bytes, COALESCE(s.n_live_tup, 0)::bigint AS linhas
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
    WHERE c.relkind = 'r' AND n.nspname = 'public'
    ORDER BY bytes DESC`;
  let maiores = [];
  try {
    maiores = await sql`
      SELECT id, numero, dados->>'cliente' AS cliente, fila, arquivado, pg_column_size(p.*)::bigint AS bytes
      FROM pedidos p ORDER BY pg_column_size(p.*) DESC LIMIT 8`;
  } catch (e) { maiores = []; }
  return {
    bytes: Number(tam.bytes),
    tabelas: tabelas.map(t => ({ nome: t.nome, bytes: Number(t.bytes), linhas: Number(t.linhas) })),
    maiores: maiores.map(p => ({ id: String(p.id), numero: p.numero, cliente: p.cliente || "", fila: p.fila, arquivado: !!p.arquivado, bytes: Number(p.bytes) }))
  };
}

async function lerNeon() {
  if (!process.env.NEON_API_KEY || !process.env.NEON_PROJECT_ID) return { configurado: false };
  const id = process.env.NEON_PROJECT_ID.trim();
  const { project: pj } = await neonGet("/projects/" + encodeURIComponent(id));
  const agora = new Date();
  const ini = new Date(Date.UTC(agora.getUTCFullYear(), agora.getUTCMonth(), 1));
  const fim = new Date(Date.UTC(agora.getUTCFullYear(), agora.getUTCMonth() + 1, 1));
  const out = {
    configurado: true,
    nome: pj.name || "",
    regiao: pj.region_id || "",
    periodo: { inicio: ini.toISOString(), fim: fim.toISOString() },
    autoscaling: { min: pj.default_endpoint_settings && pj.default_endpoint_settings.autoscaling_limit_min_cu, max: pj.default_endpoint_settings && pj.default_endpoint_settings.autoscaling_limit_max_cu },
    suspendeSeg: pj.default_endpoint_settings ? pj.default_endpoint_settings.suspend_timeout_seconds : null,
    /* números do próprio projeto (aproximados; servem de reserva) */
    projeto: { cuSeg: Number(pj.compute_time_seconds) || 0, ativoSeg: Number(pj.active_time_seconds) || 0, storageBytes: Number(pj.synthetic_storage_size) || 0, desde: pj.consumption_period_start || null }
  };
  /* tamanho/limites do computador (endpoint) */
  try {
    const { endpoints } = await neonGet("/projects/" + encodeURIComponent(id) + "/endpoints");
    const ep = (endpoints || []).find(e => e.type === "read_write") || (endpoints || [])[0];
    if (ep) {
      out.autoscaling = { min: ep.autoscaling_limit_min_cu, max: ep.autoscaling_limit_max_cu };
      out.suspendeSeg = ep.suspend_timeout_seconds;
      out.estado = ep.current_state || "";
      out.ultimaAtividade = ep.last_active || null;
    }
  } catch (e) {}
  /* consumo do mês dia a dia (planos pagos: Launch em diante) */
  try {
    const q = new URLSearchParams({ from: ini.toISOString().replace(/\.\d+Z$/, "Z"), to: new Date(Math.min(fim.getTime(), Date.now() + 3600e3)).toISOString().replace(/\.\d+Z$/, "Z"), granularity: "daily", project_ids: id, metrics: "compute_unit_seconds,root_branch_bytes_month,child_branch_bytes_month" });
    if (pj.org_id) q.set("org_id", pj.org_id);
    const j = await neonGet("/consumption_history/v2/projects?" + q.toString());
    const proj = (j.projects || []).find(p => p.project_id === id) || (j.projects || [])[0];
    const dias = new Map(); let storage = 0, plano = "";
    ((proj && proj.periods) || []).forEach(per => {
      if (per.period_plan) plano = per.period_plan;
      (per.consumption || []).forEach(c => {
        const dia = String(c.timeframe_start || "").slice(0, 10);
        (c.metrics || []).forEach(m => {
          const v = Number(m.value) || 0;
          if (m.metric_name === "compute_unit_seconds") dias.set(dia, (dias.get(dia) || 0) + v);
          else storage += v;
        });
      });
    });
    out.porDia = [...dias.entries()].sort((a, b) => a[0] < b[0] ? -1 : 1).map(([dia, cuSeg]) => ({ dia, cuSeg }));
    out.cuSeg = out.porDia.reduce((a, d) => a + d.cuSeg, 0);
    out.storageByteMes = storage;
    out.plano = plano;
    out.fonte = "consumo";
  } catch (e) {
    /* plano grátis ou chave sem acesso à organização: usa os números do projeto */
    out.cuSeg = out.projeto.cuSeg;
    out.storageByteMes = null;
    out.fonte = "projeto";
    out.avisoConsumo = e.status === 403 ? "O detalhe por dia só aparece no plano Launch (ou com a chave da organização)." : "Não consegui ler o consumo por dia (" + e.message + ").";
  }
  const cuH = out.cuSeg / 3600;
  const gbMes = out.storageByteMes != null ? out.storageByteMes / 1e9 : (out.projeto.storageBytes / 1e9) * ((Date.now() - ini.getTime()) / (fim.getTime() - ini.getTime()));
  out.custo = { cuHoras: cuH, gbMes, computeUS: cuH * PRECO.cuHora, storageUS: gbMes * PRECO.gbMes, totalUS: cuH * PRECO.cuHora + gbMes * PRECO.gbMes, precos: PRECO };
  return out;
}

export async function usoHandler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  const sessao = await exigirSessao(req, res, []);
  if (!sessao) return;
  if (!sessao.adm) return res.status(403).json({ erro: "Só o ADM vê o uso do banco." });
  if (req.method !== "GET") { res.setHeader("Allow", "GET"); return res.status(405).json({ erro: "Método não permitido." }); }
  const forcar = req.query && req.query.atualizar;
  if (!forcar && cache && cache.ate > Date.now()) return res.status(200).json(cache.dados);
  try {
    const banco = await lerBanco();
    let neon;
    try { neon = await lerNeon(); }
    catch (e) { neon = { configurado: true, erro: e.status === 401 ? "A chave NEON_API_KEY foi recusada pela Neon (confira se copiou certo)." : e.status === 404 ? "Não achei o projeto: confira o NEON_PROJECT_ID." : "Não consegui falar com a Neon (" + e.message + ")." }; }
    const dados = { geradoEm: new Date().toISOString(), banco, neon };
    cache = { ate: Date.now() + 120e3, dados };
    return res.status(200).json(dados);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ erro: "Não consegui ler o uso do banco." });
  }
}

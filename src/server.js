// ============================================================
//  SELETRIX — Multi-concursos + inscrições + pagamento (ASAAS)
//  - Vitrine pública lista concursos abertos
//  - Cada concurso tem sua página (edital + ficha de inscrição)
//  - Painel /admin: cria/edita concursos e vê inscritos por concurso
//  - Pagamento via ASAAS (Pix/boleto/cartão) + webhook
// ============================================================
const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { Pool, types } = require('pg');
const QRCode = require('qrcode');
types.setTypeParser(1082, (v) => v); // DATE volta como 'YYYY-MM-DD' (sem fuso)

const app = express();
const PORT = process.env.PORT || 3000;
app.use(express.json({ limit: '40mb' })); // PDFs/anexos chegam em base64
app.use(express.urlencoded({ extended: true, limit: '40mb' }));

// ---- Vitrine com marca por domínio (prévia de link: WhatsApp/Facebook) ----
// O WhatsApp não roda JavaScript: ele lê o HTML cru. Por isso o título, a
// descrição e a imagem precisam já sair prontos do servidor, conforme o
// domínio que foi acessado. Precisa vir ANTES do express.static.
const fs = require('fs');
const CAMINHO_INDEX = path.join(__dirname, '..', 'public', 'index.html');

function escaparHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function hostLimpo(req) {
  return String(req.headers.host || '').toLowerCase().split(':')[0].replace(/^www\./, '');
}

async function empresaPorHost(req) {
  if (!pool) return null;
  const h = hostLimpo(req);
  if (!h) return null;
  try {
    const { rows } = await pool.query(
      `SELECT id, slug, nome, subtitulo, (logo_dados IS NOT NULL) AS tem_logo FROM empresas
       WHERE ativa=TRUE AND dominio IS NOT NULL AND dominio<>''
         AND (LOWER(REPLACE(REPLACE(dominio,'https://',''),'http://','')) = $1
           OR LOWER(REPLACE(REPLACE(REPLACE(dominio,'https://',''),'http://',''),'www.','')) = $1)
       LIMIT 1`, [h]);
    return rows[0] || null;
  } catch (e) { return null; }
}

async function servirVitrine(req, res) {
  let html;
  try { html = fs.readFileSync(CAMINHO_INDEX, 'utf8'); }
  catch (e) { return res.status(500).send('index.html nao encontrado'); }

  const emp = await empresaPorHost(req);
  const proto = (req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0];
  const base = proto + '://' + String(req.headers.host || '').split(':')[0];

  const nome = emp ? emp.nome : 'Seletrix';
  const sub = (emp && emp.subtitulo) ? emp.subtitulo : 'Concursos Públicos e Processos Seletivos';
  const titulo = nome + ' — ' + sub;
  const descricao = 'Inscrições online para concursos públicos e processos seletivos. Seguras, transparentes e organizadas pela ' + nome + '.';
  const imagem = (emp && emp.tem_logo) ? (base + '/empresa/' + emp.id + '/logo') : (base + '/logo.png');
  const icone = (emp && emp.tem_logo) ? ('/empresa/' + emp.id + '/logo') : '/logo.png';

  const og = [
    '<meta property="og:type" content="website">',
    '<meta property="og:site_name" content="' + escaparHtml(nome) + '">',
    '<meta property="og:title" content="' + escaparHtml(titulo) + '">',
    '<meta property="og:description" content="' + escaparHtml(descricao) + '">',
    '<meta property="og:url" content="' + escaparHtml(base) + '/">',
    '<meta property="og:image" content="' + escaparHtml(imagem) + '">',
    '<meta name="twitter:card" content="summary_large_image">',
    '<meta name="twitter:title" content="' + escaparHtml(titulo) + '">',
    '<meta name="twitter:description" content="' + escaparHtml(descricao) + '">',
    '<meta name="twitter:image" content="' + escaparHtml(imagem) + '">',
  ].join('\n');

  html = html
    .replace(/<title>[\s\S]*?<\/title>/i, '<title>' + escaparHtml(titulo) + '</title>')
    .replace(/<meta\s+name="description"[^>]*>/i, '<meta name="description" content="' + escaparHtml(descricao) + '">')
    .replace(/<link\s+rel="icon"[^>]*>/i, '<link rel="icon" href="' + escaparHtml(icone) + '" type="image/png">\n' + og);

  res.set('Cache-Control', 'no-cache');
  res.type('html').send(html);
}

app.get('/', servirVitrine);
app.get('/index.html', servirVitrine);

app.use(express.static(path.join(__dirname, '..', 'public'), { setHeaders: (res, f) => { if (f.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate'); } }));

// ---- Banco --------------------------------------------------
const temBanco = !!process.env.DATABASE_URL;
const pool = temBanco ? new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DB_NO_SSL === '1' ? false : { rejectUnauthorized: false },
}) : null;

function slugify(s) {
  return (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'concurso';
}

async function inicializarBanco() {
  if (!pool) { console.warn('⚠️  DATABASE_URL não configurada.'); return; }
  // Tabela de candidatos (já existia)
  await pool.query(`CREATE TABLE IF NOT EXISTS candidatos (
    id SERIAL PRIMARY KEY, protocolo TEXT UNIQUE, nome TEXT NOT NULL, cpf TEXT NOT NULL,
    nascimento DATE, email TEXT, telefone TEXT, sexo TEXT, cargo TEXT NOT NULL,
    pcd BOOLEAN DEFAULT FALSE, nome_social TEXT, cidade TEXT, uf TEXT,
    status TEXT DEFAULT 'inscrito', criado_em TIMESTAMPTZ DEFAULT now());`);
  for (const col of [
    'asaas_customer_id TEXT', 'asaas_payment_id TEXT', 'invoice_url TEXT', 'concurso_id INT', 'sala_id INT',
    'bb_nosso_numero TEXT', 'bb_linha_digitavel TEXT', 'bb_codigo_barras TEXT', 'bb_qrcode_pix TEXT',
    'cep TEXT', 'endereco TEXT', 'bairro TEXT',
    'condicao_especial TEXT', 'laudo_mime TEXT', 'laudo_dados BYTEA', 'laudo_nome TEXT',
    'pcd_status TEXT', 'pcd_obs TEXT', 'pcd_analise_em TIMESTAMPTZ',
    'inscricao_ext TEXT' // número de inscrição do órgão contratante (ex.: Pedro II); se vazio, vale o protocolo
  ]) {
    await pool.query(`ALTER TABLE candidatos ADD COLUMN IF NOT EXISTS ${col}`);
  }
  // remove restrição antiga (cpf,cargo) que atrapalha multi-concurso
  await pool.query(`ALTER TABLE candidatos DROP CONSTRAINT IF EXISTS candidatos_cpf_cargo_key`).catch(() => {});
  // Isenção de taxa: pedido do candidato + comprovante + análise
  for (const col of [
    'quer_isencao BOOLEAN DEFAULT FALSE', 'isencao_motivo TEXT', 'isencao_status TEXT',
    'isencao_obs TEXT', 'isencao_doc_mime TEXT', 'isencao_doc_dados BYTEA', 'isencao_doc_nome TEXT',
    'isencao_analise_em TIMESTAMPTZ',
  ]) {
    await pool.query(`ALTER TABLE candidatos ADD COLUMN IF NOT EXISTS ${col}`);
  }
  // Tabela de concursos
  await pool.query(`CREATE TABLE IF NOT EXISTS concursos (
    id SERIAL PRIMARY KEY, slug TEXT UNIQUE, titulo TEXT, orgao TEXT, periodo TEXT,
    taxa TEXT, prova TEXT, vagas TEXT, pdf_url TEXT,
    taxa_valor NUMERIC DEFAULT 0, dias_vencimento INT DEFAULT 5,
    cargos TEXT DEFAULT '[]', aberto BOOLEAN DEFAULT TRUE, criado_em TIMESTAMPTZ DEFAULT now());`);
  // Config antiga (para migração)
  await pool.query(`CREATE TABLE IF NOT EXISTS config (id INT PRIMARY KEY DEFAULT 1, dados TEXT NOT NULL);`);
  // PDF do edital guardado no banco (permanente)
  await pool.query(`CREATE TABLE IF NOT EXISTS edital_pdf (concurso_id INT PRIMARY KEY, filename TEXT, dados BYTEA, tamanho INT, criado_em TIMESTAMPTZ DEFAULT now());`);
  // Brasão / logo do órgão (imagem) por concurso
  await pool.query(`CREATE TABLE IF NOT EXISTS brasao (concurso_id INT PRIMARY KEY, mime TEXT, dados BYTEA, tamanho INT, criado_em TIMESTAMPTZ DEFAULT now());`);
  await pool.query(`ALTER TABLE concursos ADD COLUMN IF NOT EXISTS brasao_url TEXT`);
  for (const col of ['pagamento_gateway TEXT DEFAULT \'asaas\'', 'bb_client_id TEXT', 'bb_client_secret TEXT', 'bb_app_key TEXT',
    'bb_convenio TEXT', 'bb_carteira TEXT', 'bb_variacao TEXT', 'bb_agencia TEXT', 'bb_conta TEXT',
    'bb_beneficiario_nome TEXT', 'bb_beneficiario_doc TEXT', 'bb_ambiente TEXT DEFAULT \'homologacao\'']) {
    await pool.query(`ALTER TABLE concursos ADD COLUMN IF NOT EXISTS ${col}`);
  }
  // Campos extras do concurso (gratuito / títulos)
  for (const col of ['gratuito BOOLEAN DEFAULT FALSE', 'pede_titulos BOOLEAN DEFAULT FALSE', "tipos_titulos TEXT DEFAULT '[]'", 'pede_laudo BOOLEAN DEFAULT FALSE']) {
    await pool.query(`ALTER TABLE concursos ADD COLUMN IF NOT EXISTS ${col}`);
  }
  // Datas para situação automática (abertas / andamento / encerrado)
  for (const col of ['data_inicio DATE', 'data_fim DATE', 'data_encerramento DATE']) {
    await pool.query(`ALTER TABLE concursos ADD COLUMN IF NOT EXISTS ${col}`);
  }
  // Janela de envio de títulos (o candidato só envia nesse período)
  for (const col of ['titulos_inicio DATE', 'titulos_fim DATE']) {
    await pool.query(`ALTER TABLE concursos ADD COLUMN IF NOT EXISTS ${col}`);
  }
  // Data + hora (Brasília) da janela de títulos — 'YYYY-MM-DDTHH:MM'
  for (const col of ['titulos_inicio_dt TEXT', 'titulos_fim_dt TEXT', 'laudo_inicio_dt TEXT', 'laudo_fim_dt TEXT']) {
    await pool.query(`ALTER TABLE concursos ADD COLUMN IF NOT EXISTS ${col}`);
  }
  for (const col of ['pede_isencao BOOLEAN DEFAULT FALSE', 'isencao_texto TEXT', 'isencao_inicio_dt TEXT', 'isencao_fim_dt TEXT']) {
    await pool.query(`ALTER TABLE concursos ADD COLUMN IF NOT EXISTS ${col}`);
  }
  // Metrô-SP e afins: concurso oculto (não aparece na vitrine, mas o link funciona)
  // e matrícula funcional obrigatória na inscrição.
  for (const col of ['oculto BOOLEAN DEFAULT FALSE', 'pede_matricula BOOLEAN DEFAULT FALSE', 'email_confirmacao BOOLEAN DEFAULT FALSE']) {
    await pool.query(`ALTER TABLE concursos ADD COLUMN IF NOT EXISTS ${col}`);
  }
  // Dias extras após o fim das inscrições em que o boleto/2ª via ainda é aceito.
  await pool.query(`ALTER TABLE concursos ADD COLUMN IF NOT EXISTS dias_pagamento_extra INT DEFAULT 2`);
  await pool.query(`ALTER TABLE candidatos ADD COLUMN IF NOT EXISTS matricula TEXT`);
  // Tokens temporários para o admin pré-visualizar a Área do Candidato (só leitura).
  await pool.query(`CREATE TABLE IF NOT EXISTS preview_tokens (token TEXT PRIMARY KEY, cpf TEXT, expira_em TIMESTAMPTZ);`);
  // Cartão-resposta digitalizado (o candidato vê o dele na área do candidato)
  for (const col of ['cartao_mime TEXT', 'cartao_dados BYTEA', 'cartao_nome TEXT', 'cartao_em TIMESTAMPTZ']) {
    await pool.query(`ALTER TABLE candidatos ADD COLUMN IF NOT EXISTS ${col}`);
  }
  await pool.query(`UPDATE concursos SET titulos_inicio_dt = to_char(titulos_inicio,'YYYY-MM-DD')||'T00:00' WHERE titulos_inicio IS NOT NULL AND (titulos_inicio_dt IS NULL OR titulos_inicio_dt='')`).catch(() => {});
  await pool.query(`UPDATE concursos SET titulos_fim_dt = to_char(titulos_fim,'YYYY-MM-DD')||'T23:59' WHERE titulos_fim IS NOT NULL AND (titulos_fim_dt IS NULL OR titulos_fim_dt='')`).catch(() => {});
  // Anexos de títulos enviados pelos candidatos
  await pool.query(`CREATE TABLE IF NOT EXISTS titulos (id SERIAL PRIMARY KEY, candidato_id INT, tipo TEXT, filename TEXT, mime TEXT, dados BYTEA, tamanho INT, criado_em TIMESTAMPTZ DEFAULT now());`);
  // Avaliação de cada título: deferido/indeferido + pontuação + observação.
  for (const col of ['aval_status TEXT', 'aval_pontos NUMERIC', 'aval_obs TEXT', 'aval_em TIMESTAMPTZ']) {
    await pool.query(`ALTER TABLE titulos ADD COLUMN IF NOT EXISTS ${col}`);
  }
  // Login do candidato (CPF + senha) para a Área do Candidato
  await pool.query(`CREATE TABLE IF NOT EXISTS candidato_login (cpf TEXT PRIMARY KEY, senha_hash TEXT, nome TEXT, criado_em TIMESTAMPTZ DEFAULT now());`);
  // Cadastro do candidato (sem precisar se inscrever em concurso): dados pessoais ficam na conta.
  for (const col of ['email TEXT', 'telefone TEXT', 'nascimento DATE', 'sexo TEXT', 'nome_social TEXT', 'cidade TEXT', 'uf TEXT',
    'empresa_id INT', 'cadastro_direto BOOLEAN DEFAULT FALSE', 'atualizado_em TIMESTAMPTZ']) {
    await pool.query(`ALTER TABLE candidato_login ADD COLUMN IF NOT EXISTS ${col}`);
  }
  // Etapas do concurso + arquivos de cada etapa + documentos avulsos (retificações)
  await pool.query(`CREATE TABLE IF NOT EXISTS etapas (id SERIAL PRIMARY KEY, concurso_id INT, nome TEXT, ordem INT DEFAULT 0, criado_em TIMESTAMPTZ DEFAULT now());`);
  // Formulário de inscrição: perguntas por concurso + respostas por candidato.
  // tipo: 'texto' (resposta livre) ou 'escolha' (o candidato escolhe uma das opcoes).
  await pool.query(`CREATE TABLE IF NOT EXISTS form_perguntas (id SERIAL PRIMARY KEY, concurso_id INT, texto TEXT,
    tipo TEXT DEFAULT 'texto', opcoes TEXT DEFAULT '[]', obrigatoria BOOLEAN DEFAULT TRUE, ordem INT DEFAULT 0,
    criado_em TIMESTAMPTZ DEFAULT now());`);
  await pool.query(`CREATE TABLE IF NOT EXISTS form_respostas (id SERIAL PRIMARY KEY, candidato_id INT, pergunta_id INT,
    resposta TEXT, criado_em TIMESTAMPTZ DEFAULT now(), UNIQUE(candidato_id, pergunta_id));`);
  await pool.query(`CREATE TABLE IF NOT EXISTS etapa_arquivos (id SERIAL PRIMARY KEY, etapa_id INT, filename TEXT, mime TEXT, dados BYTEA, tamanho INT, criado_em TIMESTAMPTZ DEFAULT now());`);
  await pool.query(`CREATE TABLE IF NOT EXISTS documentos (id SERIAL PRIMARY KEY, concurso_id INT, titulo TEXT, filename TEXT, mime TEXT, dados BYTEA, tamanho INT, criado_em TIMESTAMPTZ DEFAULT now());`);
  // Locação: escolas e salas por concurso
  await pool.query(`CREATE TABLE IF NOT EXISTS escolas (id SERIAL PRIMARY KEY, concurso_id INT, nome TEXT, endereco TEXT, criado_em TIMESTAMPTZ DEFAULT now());`);
  await pool.query(`CREATE TABLE IF NOT EXISTS salas (id SERIAL PRIMARY KEY, escola_id INT, nome TEXT, capacidade INT DEFAULT 0, obs TEXT, criado_em TIMESTAMPTZ DEFAULT now());`);
  // Banco de questões (geral) + imagem opcional no enunciado
  await pool.query(`CREATE TABLE IF NOT EXISTS questoes (
    id SERIAL PRIMARY KEY, enunciado TEXT, alternativas TEXT DEFAULT '[]', correta INT DEFAULT 0,
    disciplina TEXT, nivel TEXT, cargo TEXT, imagem_mime TEXT, imagem_dados BYTEA,
    criado_em TIMESTAMPTZ DEFAULT now());`);
  // Prova online + respostas/sessão por candidato
  await pool.query(`CREATE TABLE IF NOT EXISTS provas_online (id SERIAL PRIMARY KEY, concurso_id INT, titulo TEXT,
    duracao_min INT DEFAULT 60, max_saidas INT DEFAULT 2, questao_ids TEXT DEFAULT '[]', ativa BOOLEAN DEFAULT TRUE, criado_em TIMESTAMPTZ DEFAULT now());`);
  for (const col of ['inicio_em TEXT', 'tolerancia_min INT DEFAULT 0', 'tipo TEXT DEFAULT \'banco\'', 'pdf_mime TEXT', 'pdf_dados BYTEA', 'num_questoes INT DEFAULT 0', 'num_alternativas INT DEFAULT 4', 'gabarito TEXT DEFAULT \'[]\'', 'cargos TEXT DEFAULT \'[]\'', 'entrada_fim TEXT']) {
    await pool.query(`ALTER TABLE provas_online ADD COLUMN IF NOT EXISTS ${col}`);
  }
  await pool.query(`CREATE TABLE IF NOT EXISTS prova_respostas (id SERIAL PRIMARY KEY, prova_id INT, candidato_id INT, codigo TEXT,
    respostas TEXT DEFAULT '{}', status TEXT DEFAULT 'nao_iniciado', saidas INT DEFAULT 0,
    iniciado_em TIMESTAMPTZ, finalizado_em TIMESTAMPTZ, nota INT, UNIQUE(prova_id, candidato_id));`);
  // Recursos: fases (com prazo) + recursos interpostos pelos candidatos
  await pool.query(`CREATE TABLE IF NOT EXISTS recurso_fases (id SERIAL PRIMARY KEY, concurso_id INT, nome TEXT, abertura TEXT, fechamento TEXT, criado_em TIMESTAMPTZ DEFAULT now());`);
  await pool.query(`CREATE TABLE IF NOT EXISTS recursos (id SERIAL PRIMARY KEY, concurso_id INT, fase_id INT, candidato_id INT, texto TEXT,
    anexo_mime TEXT, anexo_dados BYTEA, anexo_nome TEXT, status TEXT DEFAULT 'pendente', resposta TEXT, respondido_em TIMESTAMPTZ, criado_em TIMESTAMPTZ DEFAULT now());`);
  // Anexo que a BANCA junta à resposta (ex.: cartão-resposta do candidato, planilha de pontuação).
  for (const col of ['resp_anexo_mime TEXT', 'resp_anexo_dados BYTEA', 'resp_anexo_nome TEXT']) {
    await pool.query(`ALTER TABLE recursos ADD COLUMN IF NOT EXISTS ${col}`);
  }
  // Divulgação das respostas dos recursos, por fase: o candidato só vê a resposta a partir desta data/hora.
  // Na criação da coluna, fases já sem recurso pendente ficam divulgadas (como já estavam); as demais ficam ocultas.
  // Recurso por questão: o candidato informa a questão e só pode mandar UM recurso por questão (nas demais fases, um por fase).
  const temPQ = await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name='recurso_fases' AND column_name='por_questao'");
  if (!temPQ.rows.length) {
    await pool.query('ALTER TABLE recurso_fases ADD COLUMN IF NOT EXISTS por_questao BOOLEAN DEFAULT FALSE');
    await pool.query("UPDATE recurso_fases SET por_questao=TRUE WHERE nome ILIKE '%gabarito%' OR nome ILIKE '%quest%'");
  }
  await pool.query('ALTER TABLE recurso_fases ADD COLUMN IF NOT EXISTS num_questoes INT');
  await pool.query('ALTER TABLE recursos ADD COLUMN IF NOT EXISTS questao INT');
  const temDiv = await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name='recurso_fases' AND column_name='divulgacao'");
  if (!temDiv.rows.length) {
    await pool.query('ALTER TABLE recurso_fases ADD COLUMN IF NOT EXISTS divulgacao TEXT');
    await pool.query("UPDATE recurso_fases f SET divulgacao=$1 WHERE NOT EXISTS (SELECT 1 FROM recursos r WHERE r.fase_id=f.id AND r.status='pendente')", [agoraBR()]);
  }
  // Multiempresa: empresas + vínculo do concurso
  await pool.query(`CREATE TABLE IF NOT EXISTS empresas (id SERIAL PRIMARY KEY, slug TEXT UNIQUE, nome TEXT, subtitulo TEXT,
    logo_mime TEXT, logo_dados BYTEA, ativa BOOLEAN DEFAULT TRUE, criado_em TIMESTAMPTZ DEFAULT now());`);
  await pool.query(`ALTER TABLE concursos ADD COLUMN IF NOT EXISTS empresa_id INT`);
  await pool.query(`ALTER TABLE empresas ADD COLUMN IF NOT EXISTS dominio TEXT`);
  {
    const e = await pool.query('SELECT COUNT(*)::int n FROM empresas');
    if (!e.rows[0].n) await pool.query(`INSERT INTO empresas (slug,nome,subtitulo) VALUES ('seletrix','Seletrix','Organização de Concursos Públicos')`);
    const pri = await pool.query('SELECT id FROM empresas ORDER BY id LIMIT 1');
    if (pri.rows.length) await pool.query('UPDATE concursos SET empresa_id=$1 WHERE empresa_id IS NULL', [pri.rows[0].id]);
  }
  // Professores (cadastram questões) — por empresa
  await pool.query(`CREATE TABLE IF NOT EXISTS professores (id SERIAL PRIMARY KEY, empresa_id INT, nome TEXT, email TEXT UNIQUE,
    senha_hash TEXT, disciplina TEXT, ativo BOOLEAN DEFAULT TRUE, criado_em TIMESTAMPTZ DEFAULT now());`);
  for (const col of ['professor_id INT', 'empresa_id INT', 'concurso_id INT', "cargos TEXT DEFAULT '[]'"]) {
    await pool.query(`ALTER TABLE questoes ADD COLUMN IF NOT EXISTS ${col}`);
  }
  // Correção de redações: banca (tópicos, regras), textos (imagens) e correções (1ª, 2ª e 3ª).
  await pool.query(`CREATE TABLE IF NOT EXISTS red_bancas (id SERIAL PRIMARY KEY, empresa_id INT, titulo TEXT,
    nota_max NUMERIC DEFAULT 10, discrepancia NUMERIC DEFAULT 2, topicos TEXT DEFAULT '[]', motivos_zero TEXT DEFAULT '[]',
    professores TEXT DEFAULT '[]', encerrada BOOLEAN DEFAULT FALSE, criado_em TIMESTAMPTZ DEFAULT now());`);
  await pool.query(`CREATE TABLE IF NOT EXISTS red_textos (id SERIAL PRIMARY KEY, banca_id INT, codigo TEXT, seq INT,
    mime TEXT, imagem BYTEA, tamanho INT, criado_em TIMESTAMPTZ DEFAULT now(), UNIQUE(banca_id, codigo));`);
  await pool.query(`CREATE TABLE IF NOT EXISTS red_correcoes (id SERIAL PRIMARY KEY, texto_id INT, banca_id INT, professor_id INT,
    ordem INT, notas TEXT DEFAULT '{}', zero_motivo TEXT, total NUMERIC, status TEXT DEFAULT 'pendente',
    corrigido_em TIMESTAMPTZ, criado_em TIMESTAMPTZ DEFAULT now(), UNIQUE(texto_id, ordem));`);
  await pool.query('CREATE INDEX IF NOT EXISTS red_corr_prof ON red_correcoes (banca_id, professor_id, status)');
  await pool.query('ALTER TABLE professores ADD COLUMN IF NOT EXISTS supervisor BOOLEAN DEFAULT FALSE');
  await pool.query('ALTER TABLE professores ADD COLUMN IF NOT EXISTS trocar_senha BOOLEAN DEFAULT FALSE');
  await pool.query('ALTER TABLE red_bancas ADD COLUMN IF NOT EXISTS pausada BOOLEAN DEFAULT FALSE');
  // 3ª correção fica retida até a coordenação liberar (padrão: retida).
  await pool.query('ALTER TABLE red_bancas ADD COLUMN IF NOT EXISTS terceira_liberada BOOLEAN DEFAULT FALSE');
  // Recurso contra a nota da redação: decisão registrada pela supervisão (por redação).
  for (const col of ['rec_status TEXT', 'rec_nota NUMERIC', 'rec_parecer TEXT', 'rec_em TIMESTAMPTZ', 'rec_por INT']) {
    await pool.query(`ALTER TABLE red_textos ADD COLUMN IF NOT EXISTS ${col}`);
  }
  await pool.query("ALTER TABLE red_bancas ADD COLUMN IF NOT EXISTS duplas TEXT DEFAULT '[]'");
  {
    const pri = await pool.query('SELECT id FROM empresas ORDER BY id LIMIT 1');
    if (pri.rows.length) await pool.query('UPDATE questoes SET empresa_id=$1 WHERE empresa_id IS NULL', [pri.rows[0].id]);
    // Questões antigas tinham um cargo único em texto: vira lista de um item.
    await pool.query(`UPDATE questoes SET cargos = json_build_array(cargo)::text
      WHERE (cargos IS NULL OR cargos='' OR cargos='[]') AND cargo IS NOT NULL AND cargo<>''`);
  }
  const { rows: qc } = await pool.query('SELECT COUNT(*)::int n FROM concursos');
  if (qc[0].n === 0) {
    let cfg = { titulo: 'Edital nº 01/2026', orgao: '', periodo: '', taxa: '', prova: '', vagas: '', pdf_url: '', taxa_valor: 0, dias_vencimento: 5, cargos: ['Especialista', 'Mestre'] };
    const { rows: rc } = await pool.query('SELECT dados FROM config WHERE id=1');
    if (rc.length) { try { cfg = { ...cfg, ...JSON.parse(rc[0].dados) }; } catch {} }
    const slug = slugify(cfg.titulo);
    const ins = await pool.query(
      `INSERT INTO concursos (slug,titulo,orgao,periodo,taxa,prova,vagas,pdf_url,taxa_valor,dias_vencimento,cargos,aberto)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,TRUE) RETURNING id`,
      [slug, cfg.titulo, cfg.orgao, cfg.periodo, cfg.taxa, cfg.prova, cfg.vagas, cfg.pdf_url,
       Number(cfg.taxa_valor) || 0, parseInt(cfg.dias_vencimento) || 5, JSON.stringify(cfg.cargos || [])]);
    const cid = ins.rows[0].id;
    await pool.query('UPDATE candidatos SET concurso_id=$1 WHERE concurso_id IS NULL', [cid]);
    console.log('✅ Migração: concurso inicial criado (id ' + cid + ').');
  }
  console.log('✅ Banco pronto (concursos + candidatos).');
}

function hojeBR() { return new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10); }
function agoraBR() { return new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 16); } // 'YYYY-MM-DDTHH:MM'
// Prazo de pagamento: aberto até data_fim + dias_extra (fim do dia). Sem data_fim,
// fica sempre aberto (não bloqueia). Retorna true/false.
function pagamentoAberto(dataFim, diasExtra) {
  if (!dataFim) return true;
  const base = String(dataFim).slice(0, 10); // YYYY-MM-DD
  const d = new Date(base + 'T00:00:00');
  if (isNaN(d)) return true;
  const extra = Number.isFinite(Number(diasExtra)) ? Number(diasExtra) : 2;
  d.setDate(d.getDate() + extra);
  const limite = d.toISOString().slice(0, 10) + 'T23:59'; // fim do último dia permitido
  return agoraBR() <= limite;
}
function calcSituacao(di, df, de, hoje) {
  if (de && hoje > de) return 'encerrado';
  if (df && hoje > df) return 'andamento';
  if (di && hoje < di) return 'em_breve';
  return 'abertas';
}
function calcPode(di, df, hoje) {
  if (di && hoje < di) return false; // ainda não começou
  if (df && hoje > df) return false; // já encerrou
  return true;
}
function calcTitulos(pede, ti, tf, hoje) {
  if (!pede) return { status: 'sem', pode: false };
  if (ti && hoje < ti) return { status: 'antes', pode: false };
  if (tf && hoje > tf) return { status: 'depois', pode: false };
  return { status: 'aberto', pode: true };
}
// Tipos de título: formato antigo era uma lista de textos; o novo é {nome, obrigatorio}.
// Esta função aceita os dois e sempre devolve objetos, para nada quebrar nos concursos antigos.
function normTipos(raw) {
  let lista = [];
  try { lista = JSON.parse(raw || '[]'); } catch {}
  if (!Array.isArray(lista)) lista = [];
  return lista.map((t) => {
    if (t && typeof t === 'object') return { nome: String(t.nome || '').trim(), obrigatorio: !!t.obrigatorio };
    return { nome: String(t || '').trim(), obrigatorio: false };
  }).filter((t) => t.nome);
}
function parseConcurso(r) {
  let cargos = []; try { cargos = JSON.parse(r.cargos || '[]'); } catch {}
  const tipos = normTipos(r.tipos_titulos);
  const di = r.data_inicio || null, df = r.data_fim || null, de = r.data_encerramento || null;
  const ti = r.titulos_inicio_dt || null, tf = r.titulos_fim_dt || null;
  const hoje = hojeBR();
  const tc = calcTitulos(!!r.pede_titulos, ti, tf, agoraBR());
  return {
    id: r.id, slug: r.slug, titulo: r.titulo, orgao: r.orgao, periodo: r.periodo, taxa: r.taxa,
    prova: r.prova, vagas: r.vagas, pdf_url: r.pdf_url, taxa_valor: Number(r.taxa_valor) || 0,
    dias_vencimento: r.dias_vencimento || 5, cargos, aberto: r.aberto,
    gratuito: !!r.gratuito, pede_titulos: !!r.pede_titulos, pede_laudo: !!r.pede_laudo, tipos_titulos: tipos,
    data_inicio: di, data_fim: df, data_encerramento: de,
    dias_pagamento_extra: (r.dias_pagamento_extra == null ? 2 : Number(r.dias_pagamento_extra)),
    titulos_inicio: ti, titulos_fim: tf, titulos_status: tc.status, pode_titulos: tc.pode,
    laudo_inicio: r.laudo_inicio_dt || null, laudo_fim: r.laudo_fim_dt || null, empresa_id: r.empresa_id || null,
    pede_isencao: !!r.pede_isencao, isencao_texto: r.isencao_texto || '',
    isencao_inicio: r.isencao_inicio_dt || null, isencao_fim: r.isencao_fim_dt || null,
    isencao_status: calcTitulos(!!r.pede_isencao, r.isencao_inicio_dt || null, r.isencao_fim_dt || null, agoraBR()).status,
    pode_isencao: calcTitulos(!!r.pede_isencao, r.isencao_inicio_dt || null, r.isencao_fim_dt || null, agoraBR()).pode,
    brasao_url: r.brasao_url || null,
    oculto: !!r.oculto, pede_matricula: !!r.pede_matricula, email_confirmacao: !!r.email_confirmacao,
    situacao: calcSituacao(di, df, de, hoje), pode_inscrever: calcPode(di, df, hoje),
  };
}
async function lerConcursoPorChave(key) {
  if (!pool) return null;
  const numerico = /^\d+$/.test(String(key));
  const { rows } = await pool.query(
    `SELECT * FROM concursos WHERE ${numerico ? 'id=$1' : 'slug=$1'} LIMIT 1`, [key]);
  return rows.length ? parseConcurso(rows[0]) : null;
}

// ---- ASAAS --------------------------------------------------
const ASAAS_BASE = process.env.ASAAS_ENV === 'sandbox' ? 'https://sandbox.asaas.com/api/v3' : 'https://api.asaas.com/v3';
const temAsaas = !!process.env.ASAAS_API_KEY;

// ---- E-mail (SMTP) -------------------------------------------
// Config via variáveis de ambiente no Render (nunca no código):
//   SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM (opcional)
const temEmail = !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
let _transporter = null;
function emailTransporter() {
  if (_transporter) return _transporter;
  if (!temEmail) return null;
  const nodemailer = require('nodemailer');
  const port = parseInt(process.env.SMTP_PORT) || 465;
  _transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: port === 465, // 465 = SSL; 587 = STARTTLS
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  return _transporter;
}
// Envia e-mail. NUNCA lança: em falha, só loga (o e-mail é extra, não pode
// derrubar a inscrição). Retorna true/false.
async function enviarEmail({ para, assunto, html, texto }) {
  try {
    const tp = emailTransporter();
    if (!tp || !para) return false;
    const from = process.env.SMTP_FROM || process.env.SMTP_USER;
    await tp.sendMail({ from, to: para, subject: assunto, text: texto, html });
    return true;
  } catch (e) {
    console.error('falha ao enviar e-mail:', e.message);
    return false;
  }
}
// Monta e dispara (sem aguardar) o e-mail de confirmação de inscrição.
function emailConfirmacaoInscricao({ email, nome, cargo, protocolo, concursoTitulo, invoiceUrl, isento, empresaNome }) {
  if (!email) return;
  const marca = empresaNome || 'Seletrix Concursos';
  const linhas = [];
  linhas.push(`<p>Olá, <b>${escapeHtml(nome)}</b>!</p>`);
  linhas.push(`<p>Sua inscrição em <b>${escapeHtml(concursoTitulo || 'nosso processo seletivo')}</b> foi registrada.</p>`);
  linhas.push('<table style="border-collapse:collapse;margin:12px 0">'
    + `<tr><td style="padding:4px 10px;color:#555">Protocolo</td><td style="padding:4px 10px"><b>${escapeHtml(protocolo)}</b></td></tr>`
    + `<tr><td style="padding:4px 10px;color:#555">Cargo</td><td style="padding:4px 10px">${escapeHtml(cargo || '-')}</td></tr>`
    + '</table>');
  if (isento) {
    linhas.push('<p>Você solicitou <b>isenção da taxa</b>. Acompanhe o resultado na Área do Candidato.</p>');
  } else if (invoiceUrl) {
    linhas.push(`<p>Para efetivar a inscrição, realize o pagamento da taxa:</p><p><a href="${invoiceUrl}" style="background:#0b3a5e;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Pagar taxa de inscrição</a></p>`);
  }
  linhas.push('<p style="color:#888;font-size:13px;margin-top:18px">Este é um e-mail automático de confirmação. Guarde seu número de protocolo.</p>');
  const html = `<div style="font-family:Arial,sans-serif;max-width:520px;color:#222">${linhas.join('')}<hr style="border:none;border-top:1px solid #eee;margin:16px 0"><div style="color:#888;font-size:12px">${escapeHtml(marca)}</div></div>`;
  const texto = `Ola, ${nome}! Sua inscricao em ${concursoTitulo || 'nosso processo seletivo'} foi registrada. Protocolo: ${protocolo}. Cargo: ${cargo || '-'}.`
    + (isento ? ' Voce solicitou isencao da taxa; acompanhe na Area do Candidato.' : (invoiceUrl ? ` Pague a taxa: ${invoiceUrl}` : ''));
  // dispara sem travar a resposta ao candidato
  enviarEmail({ para: email, assunto: 'Confirmação de inscrição — protocolo ' + protocolo, html, texto });
}
async function asaas(p, method, body) {
  const r = await fetch(ASAAS_BASE + p, {
    method, headers: { 'Content-Type': 'application/json', 'access_token': process.env.ASAAS_API_KEY, 'User-Agent': 'Seletrix' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.errors && j.errors[0] && j.errors[0].description) || ('ASAAS HTTP ' + r.status));
  return j;
}
// ---- Banco do Brasil (API Cobrança) ------------------------
const bbTokenCache = {}; // por concurso: { token, exp }
function bbUrls(cfg) {
  const prod = cfg.bb_ambiente === 'producao';
  return {
    oauth: prod ? 'https://oauth.bb.com.br/oauth/token' : 'https://oauth.hm.bb.com.br/oauth/token',
    api: prod ? 'https://api.bb.com.br' : 'https://api.hm.bb.com.br',
  };
}
async function bbToken(cfg) {
  const c = bbTokenCache[cfg.id];
  if (c && c.exp > Date.now() + 60000) return c.token;
  const u = bbUrls(cfg);
  const basic = Buffer.from(`${cfg.bb_client_id}:${cfg.bb_client_secret}`).toString('base64');
  const r = await fetch(u.oauth, {
    method: 'POST',
    headers: { Authorization: 'Basic ' + basic, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=client_credentials&scope=cobrancas.boletos-requisicao cobrancas.boletos-info',
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error('BB OAuth: ' + (j.error_description || j.error || ('HTTP ' + r.status)));
  bbTokenCache[cfg.id] = { token: j.access_token, exp: Date.now() + ((j.expires_in || 600) * 1000) };
  return j.access_token;
}
const soNum = (s) => String(s || '').replace(/\D/g, '');
function bbDataBR(ymd) { const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})/); return m ? (m[3] + '.' + m[2] + '.' + m[1]) : ymd; }
async function bbRegistrarBoleto(cfg, cand, valor, dueYmd) {
  const token = await bbToken(cfg);
  const u = bbUrls(cfg);
  const conv = soNum(cfg.bb_convenio);
  const conv7 = conv.padStart(7, '0').slice(-7);
  const seq10 = soNum(String(cand.id || Date.now())).padStart(10, '0').slice(-10);
  const numeroTituloCliente = '000' + conv7 + seq10; // 20 dígitos
  const corpo = {
    numeroConvenio: Number(conv), numeroCarteira: Number(soNum(cfg.bb_carteira) || 17),
    numeroVariacaoCarteira: Number(soNum(cfg.bb_variacao) || 0), codigoModalidade: 1,
    dataEmissao: bbDataBR(new Date(Date.now() - 3 * 3600000).toISOString().slice(0, 10)),
    dataVencimento: bbDataBR(dueYmd), valorOriginal: Number(Number(valor).toFixed(2)),
    indicadorAceiteTituloVencido: 'S', numeroDiasLimiteRecebimento: 30,
    codigoAceite: 'A', codigoTipoTitulo: 2, descricaoTipoTitulo: 'DM',
    indicadorPermissaoRecebimentoParcial: 'N',
    numeroTituloBeneficiario: String(cand.protocolo || cand.id).slice(0, 15),
    campoUtilizacaoBeneficiario: (cfg.bb_beneficiario_nome || 'Inscricao').slice(0, 30),
    numeroTituloCliente,
    mensagemBloquetoOcorrencia: ('Inscricao ' + (cand.protocolo || '')).slice(0, 30),
    pagador: {
      tipoInscricao: 1, numeroInscricao: Number(soNum(cand.cpf)),
      nome: (cand.nome || '').slice(0, 60), endereco: (cand.endereco || 'Nao informado').slice(0, 60),
      cep: Number(soNum(cand.cep) || 0) || 1310100, cidade: (cand.cidade || 'Sao Paulo').slice(0, 30),
      bairro: (cand.bairro || 'Centro').slice(0, 30), uf: (cand.uf || 'SP').slice(0, 2),
      telefone: soNum(cand.telefone).slice(0, 11) || undefined,
    },
    indicadorPix: 'S',
  };
  const r = await fetch(u.api + '/cobrancas/v2/boletos?gw-dev-app-key=' + encodeURIComponent(cfg.bb_app_key), {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(corpo),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('BB boleto: ' + ((j.erros && j.erros[0] && (j.erros[0].mensagem || j.erros[0].textoMensagem)) || j.message || ('HTTP ' + r.status)));
  const pix = j.qrCode || {};
  return {
    nossoNumero: j.numero || numeroTituloCliente,
    linhaDigitavel: j.linhaDigitavel || '',
    codigoBarras: j.codigoBarraNumerico || '',
    qrCodePix: pix.emv || pix.txId || '',
  };
}
async function bbConsultarBoleto(cfg, id) {
  const token = await bbToken(cfg);
  const u = bbUrls(cfg);
  const conv = Number(soNum(cfg.bb_convenio));
  const r = await fetch(u.api + '/cobrancas/v2/boletos/' + id + '?gw-dev-app-key=' + encodeURIComponent(cfg.bb_app_key) + '&numeroConvenio=' + conv, {
    method: 'GET', headers: { Authorization: 'Bearer ' + token },
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('BB consulta: HTTP ' + r.status);
  // codigoEstadoTituloCobranca: 06/07 = liquidado (varia); valorPagoSacado > 0 indica pagamento
  const pago = Number(j.valorPagoSacado || j.valorPago || 0) > 0 || [6, 7].includes(Number(j.codigoEstadoTituloCobranca));
  return { pago, raw: j };
}

function calcVencimento(concurso) {
  const maisUmDia = (ymd) => { const d = new Date(ymd + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10); };
  let due;
  if (concurso.data_fim) due = maisUmDia(String(concurso.data_fim).slice(0, 10));
  else due = new Date(Date.now() + (parseInt(concurso.dias_vencimento) || 5) * 86400000).toISOString().slice(0, 10);
  const amanha = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  if (due < amanha) due = amanha;
  return due;
}
// Endereço público do site da empresa dona do concurso (domínio próprio), senão o PUBLIC_URL geral.
async function baseDoConcurso(concurso) {
  try {
    if (pool && concurso && concurso.empresa_id) {
      const q = await pool.query('SELECT dominio FROM empresas WHERE id=$1', [concurso.empresa_id]);
      const d = String((q.rows[0] || {}).dominio || '').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      if (d) return 'https://' + d;
    }
  } catch (e) { /* usa o geral */ }
  return (process.env.PUBLIC_URL || '').trim();
}
async function criarCobranca(cand, concurso) {
  const due = calcVencimento(concurso);
  // Gateway Banco do Brasil
  if (concurso.pagamento_gateway === 'bb') {
    const cfg = await lerConfigBB(concurso.id);
    if (!cfg || !cfg.bb_client_id || !cfg.bb_client_secret || !cfg.bb_app_key || !cfg.bb_convenio) throw new Error('Configuração do Banco do Brasil incompleta neste concurso.');
    let full = cand;
    if (cand.id) { const q = await pool.query('SELECT * FROM candidatos WHERE id=$1', [cand.id]); if (q.rows[0]) full = { ...q.rows[0], protocolo: cand.protocolo || q.rows[0].protocolo }; }
    const bb = await bbRegistrarBoleto(cfg, full, Number(concurso.taxa_valor), due);
    const base = await baseDoConcurso(concurso);
    const invoiceUrl = (base || '') + '/boleto/' + encodeURIComponent(cand.protocolo || full.protocolo || '');
    return { provider: 'bb', paymentId: bb.nossoNumero, invoiceUrl, bb };
  }
  // Gateway ASAAS (padrão)
  const cliente = await asaas('/customers', 'POST', { name: cand.nome, cpfCnpj: cand.cpf, email: cand.email || undefined, mobilePhone: cand.telefone || undefined });
  const base = await baseDoConcurso(concurso);
  const cobranca = await asaas('/payments', 'POST', {
    customer: cliente.id, billingType: 'UNDEFINED', value: Number(concurso.taxa_valor),
    dueDate: due, description: (concurso.titulo || 'Inscrição') + ' — ' + cand.cargo,
    externalReference: cand.protocolo, callback: base ? { successUrl: base, autoRedirect: false } : undefined,
  });
  return { provider: 'asaas', customerId: cliente.id, paymentId: cobranca.id, invoiceUrl: cobranca.invoiceUrl };
}
async function lerConfigBB(concursoId) {
  const { rows } = await pool.query('SELECT id,bb_client_id,bb_client_secret,bb_app_key,bb_convenio,bb_carteira,bb_variacao,bb_agencia,bb_conta,bb_beneficiario_nome,bb_beneficiario_doc,bb_ambiente FROM concursos WHERE id=$1', [concursoId]);
  return rows[0] || null;
}
async function persistirPagamento(candId, pay) {
  if (pay.provider === 'bb') {
    await pool.query('UPDATE candidatos SET asaas_payment_id=$1, invoice_url=$2, bb_nosso_numero=$3, bb_linha_digitavel=$4, bb_codigo_barras=$5, bb_qrcode_pix=$6 WHERE id=$7',
      [pay.paymentId, pay.invoiceUrl, pay.bb.nossoNumero, pay.bb.linhaDigitavel, pay.bb.codigoBarras, pay.bb.qrCodePix, candId]);
  } else {
    await pool.query('UPDATE candidatos SET asaas_customer_id=$1, asaas_payment_id=$2, invoice_url=$3 WHERE id=$4',
      [pay.customerId, pay.paymentId, pay.invoiceUrl, candId]);
  }
}

// ---- Utilidades --------------------------------------------
const soDigitos = (s) => (s || '').replace(/\D/g, '');
function cpfValido(cpf) {
  cpf = soDigitos(cpf);
  if (cpf.length !== 11 || /^(\d)\1{10}$/.test(cpf)) return false;
  const calc = (b) => { let s = 0; for (let i = 0; i < b; i++) s += parseInt(cpf[i]) * (b + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
  return calc(9) === parseInt(cpf[9]) && calc(10) === parseInt(cpf[10]);
}
const emailValido = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || '');
function senhaDeNascimento(ymd) {
  // 'YYYY-MM-DD' -> 'DDMMYYYY' (senha inicial dos candidatos importados)
  const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? (m[3] + m[2] + m[1]) : '';
}
function hashSenha(senha) {
  const salt = crypto.randomBytes(16).toString('hex');
  const dk = crypto.scryptSync(String(senha), salt, 32).toString('hex');
  return salt + ':' + dk;
}
function verificaSenha(senha, armazenado) {
  try {
    const [salt, dk] = String(armazenado || '').split(':');
    if (!salt || !dk) return false;
    const calc = crypto.scryptSync(String(senha), salt, 32).toString('hex');
    return crypto.timingSafeEqual(Buffer.from(calc, 'hex'), Buffer.from(dk, 'hex'));
  } catch { return false; }
}
function escapeHtml(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function mimeDe(buf) {
  if (!buf || buf.length < 4) return '';
  if (buf.slice(0, 4).toString('latin1') === '%PDF') return 'application/pdf';
  if (buf[0] === 0xFF && buf[1] === 0xD8) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50) return 'image/png';
  return '';
}
function decodeB64(dataBase64) {
  let d = String(dataBase64 || ''); const v = d.indexOf(',');
  if (v > -1 && d.slice(0, v).includes('base64')) d = d.slice(v + 1);
  return d ? Buffer.from(d, 'base64') : null;
}
function servirArquivo(res, row) {
  if (!row || !row.dados) { res.status(404).send('Não encontrado.'); return; }
  res.setHeader('Content-Type', row.mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', 'inline; filename="' + String(row.filename || 'arquivo').replace(/[^\w.\-]/g, '_') + '"');
  res.send(row.dados);
}

// ---- Rotas públicas ----------------------------------------
app.get('/health', (req, res) => {
  // A versão do painel vem do próprio HTML: assim dá para saber se o painel.js
  // foi mesmo deployado, e não só o server.js.
  const mv = String(PAINEL_HTML || '').match(/PAINEL_VERSAO:(\S+)/);
  res.json({ ok: true, banco: temBanco, asaas: temAsaas, versao: 'recursos-por-questao-v1', painel: mv ? mv[1] : 'desconhecida' });
});

function hostLimpo(req) {
  return String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase().replace(/:\d+$/, '').replace(/^www\./, '');
}
app.get('/api/empresa-atual', async (req, res) => {
  if (!pool) return res.json({ empresa: null });
  const h = hostLimpo(req);
  if (!h) return res.json({ empresa: null });
  const { rows } = await pool.query(`SELECT id, slug, nome, subtitulo, (logo_dados IS NOT NULL) AS tem_logo FROM empresas
    WHERE ativa=TRUE AND dominio IS NOT NULL AND dominio<>'' AND (LOWER(REPLACE(REPLACE(dominio,'https://',''),'http://','')) = $1 OR LOWER(REPLACE(REPLACE(REPLACE(dominio,'https://',''),'http://',''),'www.','')) = $1) LIMIT 1`, [h]);
  res.json({ empresa: rows[0] || null });
});
app.get('/api/empresa/:slug', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const { rows } = await pool.query('SELECT id,slug,nome,subtitulo,(logo_dados IS NOT NULL) AS tem_logo FROM empresas WHERE slug=$1 AND ativa=TRUE', [req.params.slug]);
  if (!rows.length) return res.status(404).json({ erro: 'Empresa não encontrada.' });
  res.json({ empresa: rows[0] });
});
app.get('/api/concursos', async (req, res) => {
  if (!pool) return res.json({ concursos: [] });
  const slug = String(req.query.e || '').trim();
  let rows;
  if (slug) {
    const r = await pool.query('SELECT c.* FROM concursos c JOIN empresas e ON e.id=c.empresa_id WHERE c.aberto=TRUE AND c.oculto IS NOT TRUE AND e.slug=$1 ORDER BY c.criado_em DESC', [slug]);
    rows = r.rows;
  } else {
    const r = await pool.query('SELECT * FROM concursos WHERE aberto=TRUE AND oculto IS NOT TRUE ORDER BY criado_em DESC');
    rows = r.rows;
  }
  res.json({ concursos: rows.map(parseConcurso).map((c) => ({ slug: c.slug, titulo: c.titulo, orgao: c.orgao, periodo: c.periodo, taxa: c.taxa, vagas: c.vagas, gratuito: c.gratuito, prova: c.prova, situacao: c.situacao, pode_inscrever: c.pode_inscrever, data_inicio: c.data_inicio, brasao_url: c.brasao_url })) });
});

app.get('/api/concurso/:chave', async (req, res) => {
  const c = await lerConcursoPorChave(req.params.chave);
  if (!c) return res.status(404).json({ erro: 'Concurso não encontrado.' });
  let empresa = null;
  if (pool && c.empresa_id) {
    const e = await pool.query('SELECT id, slug, nome, subtitulo, (logo_dados IS NOT NULL) AS tem_logo, dominio FROM empresas WHERE id=$1', [c.empresa_id]);
    empresa = e.rows[0] || null;
  }
  let formulario = [];
  if (pool) {
    const f = await pool.query('SELECT id, texto, tipo, opcoes, obrigatoria FROM form_perguntas WHERE concurso_id=$1 ORDER BY ordem, id', [c.id]);
    formulario = f.rows.map((p) => {
      let ops = []; try { ops = JSON.parse(p.opcoes || '[]'); } catch {}
      return { id: p.id, texto: p.texto, tipo: p.tipo, opcoes: Array.isArray(ops) ? ops : [], obrigatoria: !!p.obrigatoria };
    });
  }
  res.json({ ...c, empresa, formulario });
});

// Serve o PDF do edital (guardado no banco)
app.get('/edital/:chave.pdf', async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const c = await lerConcursoPorChave(req.params.chave);
  if (!c) return res.status(404).send('Concurso não encontrado.');
  const { rows } = await pool.query('SELECT dados FROM edital_pdf WHERE concurso_id=$1', [c.id]);
  if (!rows.length || !rows[0].dados) return res.status(404).send('Edital não enviado.');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'inline; filename="edital.pdf"');
  res.send(rows[0].dados);
});

// Serve o brasão / logo do órgão (imagem guardada no banco)
app.get('/brasao/:chave', async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const c = await lerConcursoPorChave(req.params.chave);
  if (!c) return res.status(404).send('Não encontrado.');
  const { rows } = await pool.query('SELECT mime,dados FROM brasao WHERE concurso_id=$1', [c.id]);
  if (!rows.length || !rows[0].dados) return res.status(404).send('Sem brasão.');
  res.setHeader('Content-Type', rows[0].mime || 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.send(rows[0].dados);
});

// Etapas + documentos de um concurso (público, só metadados)
app.get('/api/concurso/:chave/etapas', async (req, res) => {
  if (!pool) return res.json({ etapas: [], documentos: [] });
  const c = await lerConcursoPorChave(req.params.chave);
  if (!c) return res.status(404).json({ etapas: [], documentos: [] });
  const et = await pool.query('SELECT id,nome FROM etapas WHERE concurso_id=$1 ORDER BY ordem,id', [c.id]);
  const ar = await pool.query('SELECT ea.id,ea.etapa_id,ea.filename,ea.mime FROM etapa_arquivos ea JOIN etapas e ON e.id=ea.etapa_id WHERE e.concurso_id=$1 ORDER BY ea.id', [c.id]);
  const dc = await pool.query('SELECT id,titulo,filename,mime FROM documentos WHERE concurso_id=$1 ORDER BY id DESC', [c.id]);
  const etapas = et.rows.map((e) => ({ nome: e.nome, arquivos: ar.rows.filter((a) => a.etapa_id === e.id).map((a) => ({ id: a.id, filename: a.filename, mime: a.mime })) }));
  res.json({ etapas, documentos: dc.rows });
});

// Download público dos arquivos de etapa e documentos
app.get('/arquivo/etapa/:id', async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const { rows } = await pool.query('SELECT filename,mime,dados FROM etapa_arquivos WHERE id=$1', [req.params.id]);
  servirArquivo(res, rows[0]);
});
app.get('/arquivo/documento/:id', async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const { rows } = await pool.query('SELECT filename,mime,dados FROM documentos WHERE id=$1', [req.params.id]);
  servirArquivo(res, rows[0]);
});

app.post('/api/inscricao', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Sistema não conectado ao banco. Tente novamente.' });
  try {
    const b = req.body || {};
    const concurso = await lerConcursoPorChave(b.concurso || '');
    if (!concurso) return res.status(400).json({ erro: 'Concurso inválido.' });
    if (!concurso.aberto) return res.status(400).json({ erro: 'As inscrições para este concurso estão encerradas.' });
    if (!concurso.pode_inscrever) {
      const msg = concurso.situacao === 'em_breve' ? 'As inscrições para este concurso ainda não começaram.'
        : (concurso.situacao === 'encerrado' ? 'Este processo seletivo foi encerrado.'
          : 'As inscrições para este concurso estão encerradas.');
      return res.status(400).json({ erro: msg });
    }

    const nome = (b.nome || '').trim(), cpf = soDigitos(b.cpf), cargo = (b.cargo || '').trim();
    const email = (b.email || '').trim(), telefone = soDigitos(b.telefone);
    if (nome.length < 3) return res.status(400).json({ erro: 'Informe o nome completo.' });
    if (!cpfValido(cpf)) return res.status(400).json({ erro: 'CPF inválido. Confira os números.' });
    if (!cargo) return res.status(400).json({ erro: 'Selecione o cargo desejado.' });
    if (email && !emailValido(email)) return res.status(400).json({ erro: 'E-mail inválido.' });
    if (telefone && telefone.length < 10) return res.status(400).json({ erro: 'Telefone/WhatsApp inválido.' });
    // Matrícula funcional obrigatória em concursos que a exigem (ex.: Metrô-SP).
    const matricula = String(b.matricula || '').trim().slice(0, 60);
    if (concurso.pede_matricula && !matricula) return res.status(400).json({ erro: 'Informe sua matrícula funcional.' });

    // Títulos obrigatórios: a inscrição não é criada se faltar algum.
    // Conferido aqui, antes de gravar o candidato, para não deixar inscrição pela metade.
    const obrigatorios = (concurso.pede_titulos ? (concurso.tipos_titulos || []) : []).filter((t) => t.obrigatorio);
    if (obrigatorios.length) {
      const enviados = Array.isArray(b.titulos) ? b.titulos : [];
      const temArquivoValido = (nome) => enviados.some((t) => {
        if (String(t && t.tipo || '').trim() !== nome) return false;
        let d = String(t.dataBase64 || ''); const v = d.indexOf(',');
        if (v > -1 && d.slice(0, v).includes('base64')) d = d.slice(v + 1);
        if (!d) return false;
        try {
          const buf = Buffer.from(d, 'base64');
          if (!buf.length || buf.length > 5 * 1024 * 1024) return false;
          return buf.slice(0, 4).toString('latin1') === '%PDF'
            || (buf[0] === 0xFF && buf[1] === 0xD8) || (buf[0] === 0x89 && buf[1] === 0x50);
        } catch { return false; }
      });
      const faltando = obrigatorios.map((t) => t.nome).filter((nome) => !temArquivoValido(nome));
      if (faltando.length) {
        return res.status(400).json({ erro: 'Para concluir a inscrição, anexe os títulos obrigatórios: ' + faltando.join(', ') + '.' });
      }
    }

    // Formulário de inscrição: confere as respostas antes de gravar o candidato.
    const perguntas = (await pool.query('SELECT id, texto, tipo, opcoes, obrigatoria FROM form_perguntas WHERE concurso_id=$1 ORDER BY ordem, id', [concurso.id])).rows;
    const respEnviadas = (b.formulario && typeof b.formulario === 'object') ? b.formulario : {};
    const respValidas = [];
    if (perguntas.length) {
      const semResposta = [];
      for (const p of perguntas) {
        let v = String(respEnviadas[p.id] == null ? '' : respEnviadas[p.id]).trim().slice(0, 2000);
        if (p.tipo === 'escolha' && v) {
          let ops = []; try { ops = JSON.parse(p.opcoes || '[]'); } catch {}
          if (!ops.includes(v)) v = ''; // resposta fora das opções oferecidas
        }
        if (!v) { if (p.obrigatoria) semResposta.push(p.texto); continue; }
        respValidas.push([p.id, v]);
      }
      if (semResposta.length) {
        return res.status(400).json({ erro: 'Responda as perguntas obrigatórias do formulário: ' + semResposta.join(' | ') });
      }
    }

    const dup = await pool.query('SELECT protocolo FROM candidatos WHERE cpf=$1 AND concurso_id=$2 LIMIT 1', [cpf, concurso.id]);
    if (dup.rows.length) return res.status(409).json({ erro: 'Este CPF já possui inscrição neste concurso. Protocolo: ' + dup.rows[0].protocolo });

    // Senha de acesso à Área do Candidato (cria na 1ª inscrição; confere nas próximas)
    const senha = String(b.senha || '');
    if (senha.length < 4) return res.status(400).json({ erro: 'Crie uma senha de acesso com pelo menos 4 caracteres.' });
    const lg = await pool.query('SELECT senha_hash FROM candidato_login WHERE cpf=$1', [cpf]);
    if (lg.rows.length) {
      if (!verificaSenha(senha, lg.rows[0].senha_hash))
        return res.status(409).json({ erro: 'Este CPF já tem uma senha cadastrada. Use a mesma senha que você criou na primeira inscrição.' });
    } else {
      await pool.query('INSERT INTO candidato_login (cpf,senha_hash,nome) VALUES ($1,$2,$3) ON CONFLICT (cpf) DO NOTHING', [cpf, hashSenha(senha), nome]);
    }
    await pool.query(`UPDATE candidato_login SET nome=COALESCE(NULLIF(nome,''),$2), email=COALESCE(email,$3), telefone=COALESCE(telefone,$4),
        nascimento=COALESCE(nascimento,$5::date), sexo=COALESCE(sexo,$6), nome_social=COALESCE(nome_social,$7), cidade=COALESCE(cidade,$8), uf=COALESCE(uf,$9)
      WHERE cpf=$1`, [cpf, nome, email || null, telefone || null, normalizaNasc(b.nascimento) || null, b.sexo || null,
      (b.nome_social || '').trim() || null, (b.cidade || '').trim() || null, (b.uf || '').trim().toUpperCase() || null]).catch(() => {});

    const r = await pool.query(
      `INSERT INTO candidatos (nome,cpf,nascimento,email,telefone,sexo,cargo,pcd,nome_social,cidade,uf,concurso_id,matricula)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
      [nome, cpf, b.nascimento || null, email || null, telefone || null, b.sexo || null, cargo,
       b.pcd === true || b.pcd === 'on' || b.pcd === 'sim', (b.nome_social || '').trim() || null,
       (b.cidade || '').trim() || null, (b.uf || '').trim().toUpperCase() || null, concurso.id, matricula || null]);
    const id = r.rows[0].id;
    const protocolo = 'SLX2026' + String(id).padStart(5, '0');
    await pool.query('UPDATE candidatos SET protocolo=$1 WHERE id=$2', [protocolo, id]);

    // Laudo PcD anexado já na inscrição (opcional — também pode vir depois pela
    // Área do Candidato). Só salva se marcou PcD e mandou arquivo válido.
    const ehPcd = b.pcd === true || b.pcd === 'on' || b.pcd === 'sim';
    if (ehPcd && b.laudo_base64) {
      try {
        const buf = decodeB64(b.laudo_base64);
        const mime = buf && mimeDe(buf);
        if (buf && mime && buf.length <= 5 * 1024 * 1024) {
          await pool.query('UPDATE candidatos SET laudo_mime=$1, laudo_dados=$2, laudo_nome=$3 WHERE id=$4',
            [mime, buf, String(b.laudo_nome || 'laudo').slice(0, 200), id]);
        }
      } catch (e) { console.error('laudo na inscrição:', e.message); }
    }

    // Pedido de isenção: o candidato marcou que quer e o concurso permite agora.
    const querIsencao = concurso.pede_isencao && concurso.pode_isencao
      && (b.quer_isencao === true || b.quer_isencao === 'on' || b.quer_isencao === 'sim');
    if (querIsencao) {
      await pool.query("UPDATE candidatos SET quer_isencao=TRUE, isencao_status='pendente', isencao_motivo=$1, status='isencao_pendente' WHERE id=$2",
        [String(b.isencao_motivo || '').trim().slice(0, 300) || null, id]);
    }

    // Respostas do formulário (já conferidas acima).
    for (const [pid, valor] of respValidas) {
      await pool.query('INSERT INTO form_respostas (candidato_id,pergunta_id,resposta) VALUES ($1,$2,$3) ON CONFLICT (candidato_id,pergunta_id) DO UPDATE SET resposta=EXCLUDED.resposta', [id, pid, valor]);
    }

    // Anexos de títulos (se o concurso pedir)
    if (concurso.pede_titulos && Array.isArray(b.titulos)) {
      for (const t of b.titulos.slice(0, 10)) {
        try {
          let d = String(t.dataBase64 || ''); const v = d.indexOf(','); if (v > -1 && d.slice(0, v).includes('base64')) d = d.slice(v + 1);
          if (!d) continue;
          const buf = Buffer.from(d, 'base64');
          if (buf.length > 5 * 1024 * 1024) continue;
          const mime = buf.slice(0, 4).toString('latin1') === '%PDF' ? 'application/pdf'
            : (buf[0] === 0xFF && buf[1] === 0xD8 ? 'image/jpeg'
              : (buf[0] === 0x89 && buf[1] === 0x50 ? 'image/png' : ''));
          if (!mime) continue;
          await pool.query('INSERT INTO titulos (candidato_id,tipo,filename,mime,dados,tamanho) VALUES ($1,$2,$3,$4,$5,$6)',
            [id, String(t.tipo || '').slice(0, 120), String(t.filename || 'arquivo').slice(0, 200), mime, buf, buf.length]);
        } catch (e) { console.error('titulo:', e.message); }
      }
    }

    const cobrar = !concurso.gratuito && Number(concurso.taxa_valor) > 0 && (concurso.pagamento_gateway === 'bb' || temAsaas);

    // E-mail de confirmação — só se o concurso ativou a opção e o candidato tem e-mail.
    let dispararEmail = null;
    if (concurso.email_confirmacao && email) {
      let empresaNome = '';
      try {
        const en = await pool.query('SELECT e.nome FROM concursos c LEFT JOIN empresas e ON e.id=c.empresa_id WHERE c.id=$1', [concurso.id]);
        empresaNome = (en.rows[0] && en.rows[0].nome) || '';
      } catch (e) { /* ignora */ }
      dispararEmail = (invoiceUrl, isento) => emailConfirmacaoInscricao({
        email, nome, cargo, protocolo, concursoTitulo: concurso.titulo, invoiceUrl, isento, empresaNome,
      });
    }

    if (querIsencao) { if (dispararEmail) dispararEmail(null, true); return res.json({ ok: true, protocolo, nome, cargo, invoiceUrl: null, cobrar: false, isencao: true }); }
    if (!cobrar) { if (dispararEmail) dispararEmail(null, false); return res.json({ ok: true, protocolo, nome, cargo, invoiceUrl: null, cobrar: false }); }
    try {
      const pay = await criarCobranca({ id, nome, cpf, email, telefone, cargo, protocolo }, concurso);
      await pool.query("UPDATE candidatos SET status='aguardando_pagamento' WHERE id=$1", [id]);
      await persistirPagamento(id, pay);
      if (dispararEmail) dispararEmail(pay.invoiceUrl, false);
      return res.json({ ok: true, protocolo, nome, cargo, invoiceUrl: pay.invoiceUrl, cobrar: true });
    } catch (e) {
      console.error('ASAAS falhou:', e.message);
      await pool.query("UPDATE candidatos SET status='aguardando_pagamento' WHERE id=$1", [id]);
      if (dispararEmail) dispararEmail(null, false);
      return res.json({ ok: true, protocolo, nome, cargo, invoiceUrl: null, cobrar: true, avisoPagamento: true });
    }
  } catch (e) {
    console.error('Erro inscrição:', e.message);
    return res.status(500).json({ erro: 'Não foi possível concluir a inscrição. Tente novamente.' });
  }
});

// ---- Área do Candidato (login CPF + senha) -----------------
// ---- Esqueci minha senha (Área do Candidato) ----------------
// O candidato informa CPF + data de nascimento. Se conferir com alguma
// inscrição, o sistema gera uma senha nova e manda SÓ para o e-mail
// cadastrado (nunca mostra na tela). Limite de tentativas por CPF e por IP.
const _esqueciTent = new Map();
function esqueciLimite(chave, max) {
  const agora = Date.now(), janela = 60 * 60 * 1000;
  const l = (_esqueciTent.get(chave) || []).filter((t) => agora - t < janela);
  if (l.length >= max) { _esqueciTent.set(chave, l); return false; }
  l.push(agora); _esqueciTent.set(chave, l); return true;
}
function mascararEmail(e) {
  const [u, d] = String(e || '').split('@');
  if (!d) return '';
  return (u.length <= 2 ? u[0] + '*' : u.slice(0, 2) + '***') + '@' + d;
}
function senhaProvisoria() {
  const alf = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // sem 0/O, 1/I, que confundem
  let s = '';
  for (const b of crypto.randomBytes(8)) s += alf[b % alf.length];
  return s;
}
function normalizaNasc(v) {
  const s = String(v || '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return m[1] + '-' + m[2] + '-' + m[3];
  m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/); if (m) return m[3] + '-' + m[2].padStart(2, '0') + '-' + m[1].padStart(2, '0');
  m = s.replace(/\D/g, '').match(/^(\d{2})(\d{2})(\d{4})$/); if (m) return m[3] + '-' + m[2] + '-' + m[1];
  return '';
}
// ---- Cadastro do candidato (sem inscrição em concurso) ----------------
async function lerPerfil(cpf) {
  if (!pool) return null;
  const q = await pool.query(`SELECT cpf, nome, email, telefone, to_char(nascimento,'YYYY-MM-DD') AS nascimento, sexo, nome_social, cidade, uf
    FROM candidato_login WHERE cpf=$1`, [cpf]).catch(() => ({ rows: [] }));
  return q.rows[0] || null;
}
function validaPerfil(b) {
  const p = {
    nome: String(b.nome || '').trim().replace(/\s+/g, ' ').slice(0, 150),
    email: String(b.email || '').trim().toLowerCase().slice(0, 150),
    telefone: soDigitos(b.telefone).slice(0, 13),
    nascimento: normalizaNasc(b.nascimento),
    sexo: String(b.sexo || '').trim().slice(0, 30) || null,
    nome_social: String(b.nome_social || '').trim().slice(0, 150) || null,
    cidade: String(b.cidade || '').trim().slice(0, 80) || null,
    uf: String(b.uf || '').trim().toUpperCase().slice(0, 2) || null,
  };
  if (p.nome.length < 3 || !p.nome.includes(' ')) return { erro: 'Informe o nome completo.' };
  if (!p.nascimento) return { erro: 'Informe a data de nascimento.' };
  if (!emailValido(p.email)) return { erro: 'Informe um e-mail válido. É por ele que você recupera a senha.' };
  if (p.telefone && p.telefone.length < 10) return { erro: 'Telefone/WhatsApp inválido.' };
  return { p };
}
const cadastroTentativas = new Map();
app.post('/api/candidato/cadastro', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível no momento.' });
  const b = req.body || {};
  const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const agora = Date.now(), lista = (cadastroTentativas.get(ip) || []).filter((t) => agora - t < 3600e3);
  if (lista.length >= 20) return res.status(429).json({ erro: 'Muitas tentativas. Aguarde um pouco e tente de novo.' });
  lista.push(agora); cadastroTentativas.set(ip, lista);
  const cpf = soDigitos(b.cpf);
  if (!cpfValido(cpf)) return res.status(400).json({ erro: 'CPF inválido. Confira os números.' });
  const v = validaPerfil(b); if (v.erro) return res.status(400).json({ erro: v.erro });
  const senha = String(b.senha || '');
  if (senha.length < 6) return res.status(400).json({ erro: 'Crie uma senha com pelo menos 6 caracteres.' });
  const ja = await pool.query('SELECT 1 FROM candidato_login WHERE cpf=$1', [cpf]);
  if (ja.rows.length) return res.status(409).json({ erro: 'Este CPF já tem cadastro. Entre com seu CPF e senha, ou use "Esqueci minha senha".' });
  let empId = null;
  const slug = String(b.empresa || '').trim();
  if (slug) { const e = await pool.query('SELECT id FROM empresas WHERE slug=$1', [slug]); if (e.rows.length) empId = e.rows[0].id; }
  const p = v.p;
  const ins = await pool.query(`INSERT INTO candidato_login (cpf, senha_hash, nome, email, telefone, nascimento, sexo, nome_social, cidade, uf, empresa_id, cadastro_direto, atualizado_em)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,TRUE,now()) ON CONFLICT (cpf) DO NOTHING RETURNING cpf`,
    [cpf, hashSenha(senha), p.nome, p.email, p.telefone || null, p.nascimento, p.sexo, p.nome_social, p.cidade, p.uf, empId]);
  if (!ins.rows.length) return res.status(409).json({ erro: 'Este CPF já tem cadastro. Entre com seu CPF e senha, ou use "Esqueci minha senha".' });
  res.json({ ok: true });
});
// Lê os dados do cadastro (para preencher a inscrição) — exige CPF + senha.
app.post('/api/candidato/perfil', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const cpf = await autenticaCandidato(req.body);
  if (!cpf) return res.status(401).json({ erro: 'CPF ou senha inválidos.' });
  res.json({ ok: true, perfil: await lerPerfil(cpf) });
});
// Candidato atualiza os próprios dados (não mexe nas inscrições já feitas).
app.post('/api/candidato/perfil/salvar', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  if (await ehPreview(req.body)) return res.status(403).json({ erro: 'Prévia do painel: somente leitura.' });
  const cpf = await autenticaCandidato(req.body);
  if (!cpf) return res.status(401).json({ erro: 'Sessão expirada. Entre de novo.' });
  const v = validaPerfil((req.body || {}).perfil || {}); if (v.erro) return res.status(400).json({ erro: v.erro });
  const p = v.p;
  await pool.query(`UPDATE candidato_login SET nome=$2, email=$3, telefone=$4, nascimento=$5, sexo=$6, nome_social=$7, cidade=$8, uf=$9, atualizado_em=now() WHERE cpf=$1`,
    [cpf, p.nome, p.email, p.telefone || null, p.nascimento, p.sexo, p.nome_social, p.cidade, p.uf]);
  res.json({ ok: true, perfil: await lerPerfil(cpf) });
});

app.post('/api/candidato/esqueci-senha', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível no momento.' });
  const b = req.body || {};
  const cpf = soDigitos(b.cpf);
  const nasc = normalizaNasc(b.nascimento);
  if (!cpfValido(cpf)) return res.status(400).json({ erro: 'Informe um CPF válido.' });
  if (!nasc) return res.status(400).json({ erro: 'Informe sua data de nascimento.' });
  const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  if (!esqueciLimite('cpf:' + cpf, 3) || !esqueciLimite('ip:' + ip, 15))
    return res.status(429).json({ erro: 'Muitas tentativas. Aguarde 1 hora e tente de novo, ou fale com o suporte.' });
  const { rows } = await pool.query(
    `SELECT k.nome, k.email, to_char(k.nascimento,'YYYY-MM-DD') AS nasc, e.nome AS empresa
       FROM candidatos k LEFT JOIN concursos c ON c.id=k.concurso_id LEFT JOIN empresas e ON e.id=c.empresa_id
      WHERE regexp_replace(k.cpf,'\\D','','g')=$1 ORDER BY k.id DESC`, [cpf]);
  // Quem só fez o cadastro (sem inscrição) usa os dados da própria conta.
  const cad = await pool.query(`SELECT l.nome, l.email, to_char(l.nascimento,'YYYY-MM-DD') AS nasc, e.nome AS empresa
      FROM candidato_login l LEFT JOIN empresas e ON e.id=l.empresa_id WHERE l.cpf=$1`, [cpf]);
  if (cad.rows.length && cad.rows[0].nasc) rows.unshift(cad.rows[0]);
  if (!rows.length) return res.status(404).json({ erro: 'Não encontramos cadastro nem inscrição com este CPF.' });
  const comData = rows.filter((r) => r.nasc);
  if (!comData.length) return res.status(409).json({ erro: 'Sua inscrição não tem data de nascimento cadastrada. Fale com o suporte para redefinir a senha.' });
  const conf = comData.filter((r) => r.nasc === nasc);
  if (!conf.length) return res.status(400).json({ erro: 'A data de nascimento não confere com a da inscrição.' });
  const alvo = conf.find((r) => r.email) || rows.find((r) => r.email);
  if (!alvo || !alvo.email) return res.status(409).json({ erro: 'Não há e-mail cadastrado na sua inscrição. Fale com o suporte para redefinir a senha.' });
  if (!temEmail) return res.status(503).json({ erro: 'O envio de e-mails está indisponível no momento. Fale com o suporte.' });
  const nova = senhaProvisoria();
  const marca = alvo.empresa || 'Seletrix Concursos';
  const html = `<div style="font-family:Arial,sans-serif;max-width:520px;color:#222">`
    + `<p>Olá, <b>${escapeHtml(alvo.nome)}</b>!</p>`
    + `<p>Recebemos um pedido para redefinir a senha da sua <b>Área do Candidato</b>.</p>`
    + `<p>Sua nova senha é:</p><p style="font-size:22px;font-weight:bold;letter-spacing:3px;background:#f2f5f8;padding:12px 16px;border-radius:8px;display:inline-block">${nova}</p>`
    + `<p>Entre com seu <b>CPF</b> e essa senha. Digite exatamente como está acima (letras maiúsculas).</p>`
    + `<p style="color:#888;font-size:13px">Se não foi você que pediu, pode ignorar: sua inscrição continua normal, só a senha mudou para a de cima.</p>`
    + `<hr style="border:none;border-top:1px solid #eee;margin:16px 0"><div style="color:#888;font-size:12px">${escapeHtml(marca)}</div></div>`;
  const texto = `Ola, ${alvo.nome}! Sua nova senha da Area do Candidato e: ${nova} . Entre com seu CPF e essa senha (letras maiusculas).`;
  const ok = await enviarEmail({ para: alvo.email, assunto: 'Nova senha — Área do Candidato', html, texto });
  if (!ok) return res.status(502).json({ erro: 'Não conseguimos enviar o e-mail agora. Tente mais tarde ou fale com o suporte.' });
  // Só troca a senha depois que o e-mail saiu (senão o candidato ficaria sem nenhuma).
  await pool.query(`INSERT INTO candidato_login (cpf, senha_hash, nome) VALUES ($1,$2,$3)
    ON CONFLICT (cpf) DO UPDATE SET senha_hash=EXCLUDED.senha_hash`, [cpf, hashSenha(nova), alvo.nome]);
  res.json({ ok: true, email: mascararEmail(alvo.email) });
});

app.post('/api/candidato/login', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  let cpf = soDigitos((req.body || {}).cpf);
  const senha = String((req.body || {}).senha || '');
  // Prévia do admin: token no lugar de cpf+senha. Resolve o CPF pelo token válido.
  const tk = String((req.body || {}).preview_token || '');
  if (tk) {
    await pool.query(`CREATE TABLE IF NOT EXISTS preview_tokens (token TEXT PRIMARY KEY, cpf TEXT, expira_em TIMESTAMPTZ);`).catch(() => {});
    const t = await pool.query('SELECT cpf FROM preview_tokens WHERE token=$1 AND expira_em > now()', [tk]).catch(() => ({ rows: [] }));
    if (!t.rows.length) return res.status(401).json({ erro: 'Prévia expirada. Gere um novo acesso no painel.' });
    cpf = soDigitos(t.rows[0].cpf);
  } else {
    if (!cpfValido(cpf) || !senha) return res.status(400).json({ erro: 'Informe CPF e senha.' });
    const lg = await pool.query('SELECT senha_hash, nome FROM candidato_login WHERE cpf=$1', [cpf]);
    const okSenha = lg.rows.length && (verificaSenha(senha, lg.rows[0].senha_hash) ||
      (/^[\d\/.\-\s]+$/.test(senha) && soDigitos(senha).length === 8 && verificaSenha(soDigitos(senha), lg.rows[0].senha_hash)));
    if (!okSenha)
      return res.status(401).json({ erro: 'CPF ou senha inválidos. Se ainda não tem cadastro, clique em "Criar meu cadastro".' });
  }
  const empSlug = String((req.body || {}).empresa || '').trim();
  const paramsL = [cpf];
  let filtroEmp = '';
  if (empSlug) { paramsL.push(empSlug); filtroEmp = ' AND e.slug=$' + paramsL.length; }
  const { rows } = await pool.query(
    `SELECT k.id, k.protocolo, k.cargo, k.status, k.invoice_url, k.criado_em, k.concurso_id,
            k.condicao_especial, (k.laudo_dados IS NOT NULL) AS tem_laudo, k.laudo_nome,
            c.titulo AS concurso, c.slug, c.gratuito, c.taxa_valor, c.pagamento_gateway, c.data_fim, c.dias_pagamento_extra, c.prova, c.pede_laudo, c.laudo_inicio_dt, c.laudo_fim_dt,
            c.pede_titulos, c.tipos_titulos, c.titulos_inicio_dt, c.titulos_fim_dt,
            k.quer_isencao, k.isencao_status, k.isencao_motivo, k.isencao_obs, (k.isencao_doc_dados IS NOT NULL) AS tem_isencao_doc, k.isencao_doc_nome,
            k.pcd, k.pcd_status, k.pcd_obs, (k.cartao_dados IS NOT NULL) AS tem_cartao,
            c.pede_isencao, c.isencao_texto, c.isencao_inicio_dt, c.isencao_fim_dt
     FROM candidatos k LEFT JOIN concursos c ON c.id=k.concurso_id LEFT JOIN empresas e ON e.id=c.empresa_id
     WHERE k.cpf=$1${filtroEmp} ORDER BY k.id DESC`, paramsL);
  const ids = rows.map((r) => r.id);
  const concIds = Array.from(new Set(rows.map((r) => r.concurso_id).filter(Boolean)));
  const porCand = {};
  if (ids.length) {
    const t = await pool.query('SELECT id, candidato_id, tipo, filename FROM titulos WHERE candidato_id = ANY($1::int[]) ORDER BY id', [ids]);
    t.rows.forEach((x) => { (porCand[x.candidato_id] = porCand[x.candidato_id] || []).push({ id: x.id, tipo: x.tipo, filename: x.filename }); });
  }
  const agora = agoraBR();
  const fasesPorConc = {};
  if (concIds.length) {
    const f = await pool.query('SELECT id, concurso_id, nome, abertura, fechamento, por_questao, num_questoes FROM recurso_fases WHERE concurso_id = ANY($1::int[]) ORDER BY id', [concIds]);
    f.rows.forEach((x) => { const c = calcFase(x.abertura, x.fechamento, agora); (fasesPorConc[x.concurso_id] = fasesPorConc[x.concurso_id] || []).push({ id: x.id, nome: x.nome, abertura: x.abertura, fechamento: x.fechamento, status: c.status, pode: c.pode, por_questao: !!x.por_questao, num_questoes: x.num_questoes }); });
  }
  const recursosPorCand = {};
  if (ids.length) {
    const rc = await pool.query(`SELECT r.id, r.candidato_id, r.fase_id, r.questao, r.texto, r.status, r.resposta, r.criado_em, r.anexo_nome, (r.anexo_dados IS NOT NULL) AS tem_anexo,
      r.resp_anexo_nome, (r.resp_anexo_dados IS NOT NULL) AS tem_resp_anexo, f.nome AS fase_nome, f.divulgacao
      FROM recursos r LEFT JOIN recurso_fases f ON f.id=r.fase_id WHERE r.candidato_id = ANY($1::int[]) ORDER BY r.id DESC`, [ids]);
    rc.rows.forEach((x) => {
      // Resposta ainda não divulgada: o candidato só vê "em análise".
      if (!respDivulgada(x.divulgacao, agora)) { x.status = 'pendente'; x.resposta = null; x.tem_resp_anexo = false; x.resp_anexo_nome = null; }
      delete x.divulgacao; (recursosPorCand[x.candidato_id] = recursosPorCand[x.candidato_id] || []).push(x); });
  }
  // Provas online disponíveis para cada candidato: mesma regra do "Gerar acessos"
  // (prova ativa, do concurso dele e do cargo dele). Junta o status da tentativa,
  // se já existir, para o candidato saber se já fez.
  const provasPorCand = {};
  if (ids.length) {
    const pv = await pool.query(`SELECT k.id AS candidato_id, p.id AS prova_id, p.titulo, p.duracao_min,
        p.inicio_em, p.entrada_fim, p.tolerancia_min, p.tipo, pr.status, pr.nota
      FROM candidatos k
      JOIN provas_online p ON p.concurso_id = k.concurso_id AND p.ativa = TRUE
      LEFT JOIN prova_respostas pr ON pr.prova_id = p.id AND pr.candidato_id = k.id
      WHERE k.id = ANY($1::int[])
        AND (jsonb_array_length(COALESCE(NULLIF(p.cargos,''),'[]')::jsonb) = 0
             OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(NULLIF(p.cargos,''),'[]')::jsonb) AS x(c)
                         WHERE ${normCargoSQL('x.c')} = ${normCargoSQL('k.cargo')}))
      ORDER BY p.id DESC`, [ids]).catch((e) => { console.error('provas do candidato:', e.message); return { rows: [] }; });
    pv.rows.forEach((x) => {
      const jan = janelaEntrada(x);
      (provasPorCand[x.candidato_id] = provasPorCand[x.candidato_id] || []).push({
        prova_id: x.prova_id, titulo: x.titulo, duracao_min: x.duracao_min, tipo: x.tipo || 'banco',
        inicio_em: x.inicio_em || '', inicio_fmt: x.inicio_em ? fmtDTBR(x.inicio_em) : '',
        entrada_fim: x.entrada_fim || '', entrada_fim_fmt: x.entrada_fim ? fmtDTBR(x.entrada_fim) : '',
        status: x.status || 'nao_iniciado', nota: x.nota,
        pode_entrar: jan.pode, janela_motivo: jan.motivo || '',
      });
    });
  }
  const inscricoes = rows.map((r) => {
    const tipos = normTipos(r.tipos_titulos);
    const ti = r.titulos_inicio_dt || null, tf = r.titulos_fim_dt || null;
    const tc = calcTitulos(!!r.pede_titulos, ti, tf, agora);
    return {
      id: r.id, protocolo: r.protocolo, cargo: r.cargo, status: r.status, invoice_url: r.invoice_url, criado_em: r.criado_em,
      concurso: r.concurso, slug: r.slug, gratuito: r.gratuito, prova: r.prova,
      cobra: (!r.gratuito && Number(r.taxa_valor) > 0 && (r.pagamento_gateway === 'bb' || temAsaas)),
      pagamento_aberto: pagamentoAberto(r.data_fim, r.dias_pagamento_extra),
      pede_titulos: !!r.pede_titulos, tipos_titulos: tipos, titulos_inicio: ti, titulos_fim: tf,
      titulos_status: tc.status, pode_titulos: tc.pode, titulos: porCand[r.id] || [],
      recurso_fases: fasesPorConc[r.concurso_id] || [], meus_recursos: recursosPorCand[r.id] || [],
      pede_laudo: !!r.pede_laudo, condicao_especial: r.condicao_especial || '', tem_laudo: !!r.tem_laudo, laudo_nome: r.laudo_nome || '',
      laudo_inicio: r.laudo_inicio_dt || null, laudo_fim: r.laudo_fim_dt || null, empresa_id: r.empresa_id || null,
      laudo_status: calcJanelaLaudo(!!r.pede_laudo, r.laudo_inicio_dt, r.laudo_fim_dt, agora).status,
      pode_laudo: calcJanelaLaudo(!!r.pede_laudo, r.laudo_inicio_dt, r.laudo_fim_dt, agora).pode,
      pcd: !!r.pcd, pcd_status: r.pcd_status || '', pcd_obs: r.pcd_obs || '',
      tem_cartao: !!r.tem_cartao,
      pede_isencao: !!r.pede_isencao, isencao_texto: r.isencao_texto || '',
      quer_isencao: !!r.quer_isencao, isencao_status: r.isencao_status || '', isencao_motivo: r.isencao_motivo || '',
      isencao_obs: r.isencao_obs || '', tem_isencao_doc: !!r.tem_isencao_doc, isencao_doc_nome: r.isencao_doc_nome || '',
      isencao_inicio: r.isencao_inicio_dt || null, isencao_fim: r.isencao_fim_dt || null,
      isencao_prazo_status: calcTitulos(!!r.pede_isencao, r.isencao_inicio_dt, r.isencao_fim_dt, agora).status,
      pode_enviar_isencao: calcTitulos(!!r.pede_isencao, r.isencao_inicio_dt, r.isencao_fim_dt, agora).pode,
      provas_online: provasPorCand[r.id] || [],
    };
  });
  // Nome: no login normal veio de candidato_login; na prévia, pega do candidato.
  let nomeCand = '';
  try {
    const nq = await pool.query('SELECT nome FROM candidatos WHERE cpf=$1 ORDER BY id DESC LIMIT 1', [cpf]);
    if (nq.rows.length) nomeCand = nq.rows[0].nome || '';
  } catch (e) { /* ignora */ }
  const perfil = await lerPerfil(cpf);
  if (perfil && perfil.nome) nomeCand = perfil.nome;
  res.json({ ok: true, nome: nomeCand || 'candidato', cpf, inscricoes, perfil });
});
function respDivulgada(div, agora) { return !!div && String(div) <= (agora || agoraBR()); }
function calcFase(ab, fe, agora) {
  if (!ab || !fe) return { status: 'indefinido', pode: false };
  if (agora < ab) return { status: 'antes', pode: false };
  if (agora > fe) return { status: 'depois', pode: false };
  return { status: 'aberto', pode: true };
}
function calcJanelaLaudo(pede, ab, fe, agora) {
  if (!pede) return { status: 'off', pode: false };
  if (!ab && !fe) return { status: 'aberto', pode: true };
  if (ab && agora < ab) return { status: 'antes', pode: false };
  if (fe && agora > fe) return { status: 'depois', pode: false };
  return { status: 'aberto', pode: true };
}

// Candidato envia um título (só dentro da janela)
async function autenticaCandidato(b) {
  const cpf = soDigitos((b || {}).cpf), senha = String((b || {}).senha || '');
  // Modo prévia (admin): um token temporário no lugar da senha. Só concede acesso
  // de LEITURA — as rotas de escrita checam isso à parte (ver ehPreview).
  const tk = String((b || {}).preview_token || '');
  if (tk && pool) {
    const t = await pool.query('SELECT cpf FROM preview_tokens WHERE token=$1 AND expira_em > now()', [tk]);
    if (t.rows.length && (!cpf || soDigitos(t.rows[0].cpf) === cpf)) return soDigitos(t.rows[0].cpf);
  }
  if (!cpfValido(cpf) || !senha) return null;
  const lg = await pool.query('SELECT senha_hash FROM candidato_login WHERE cpf=$1', [cpf]);
  if (!lg.rows.length || !verificaSenha(senha, lg.rows[0].senha_hash)) return null;
  return cpf;
}
// True quando a requisição veio de uma prévia do admin (token), não do candidato real.
async function ehPreview(b) {
  const tk = String((b || {}).preview_token || '');
  if (!tk || !pool) return false;
  const t = await pool.query('SELECT 1 FROM preview_tokens WHERE token=$1 AND expira_em > now()', [tk]);
  return t.rows.length > 0;
}
// Admin gera um token de prévia para ver a Área de um candidato (10 min, só leitura).
app.post('/admin/inscrito/:id/preview', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  // Garante a tabela mesmo se a migração do boot não tiver rodado.
  await pool.query(`CREATE TABLE IF NOT EXISTS preview_tokens (token TEXT PRIMARY KEY, cpf TEXT, expira_em TIMESTAMPTZ);`).catch(() => {});
  const k = await pool.query('SELECT cpf FROM candidatos WHERE id=$1', [parseInt(req.params.id)]);
  if (!k.rows.length) return res.status(404).json({ erro: 'Candidato não encontrado.' });
  const cpf = soDigitos(k.rows[0].cpf);
  const token = 'pv_' + require('crypto').randomBytes(24).toString('hex');
  await pool.query("INSERT INTO preview_tokens (token, cpf, expira_em) VALUES ($1,$2, now() + interval '10 minutes')", [token, cpf]);
  await pool.query("DELETE FROM preview_tokens WHERE expira_em < now()"); // limpeza
  // slug da empresa do candidato, para abrir a Área na marca certa
  const emp = await pool.query(`SELECT e.slug FROM candidatos k JOIN concursos c ON c.id=k.concurso_id JOIN empresas e ON e.id=c.empresa_id WHERE k.id=$1`, [parseInt(req.params.id)]);
  const slug = emp.rows.length ? emp.rows[0].slug : '';
  res.json({ ok: true, token, cpf, empresa: slug });
});
app.post('/api/candidato/titulo', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const b = req.body || {};

  if (await ehPreview(req.body)) return res.status(403).json({ erro: 'Modo prévia (admin): apenas visualização. Ações ficam desativadas.' });
  const cpf = await autenticaCandidato(b);
  if (!cpf) return res.status(401).json({ erro: 'Sessão inválida. Entre novamente.' });
  const cand = await pool.query('SELECT id, concurso_id FROM candidatos WHERE id=$1 AND cpf=$2', [parseInt(b.inscricao_id), cpf]);
  if (!cand.rows.length) return res.status(404).json({ erro: 'Inscrição não encontrada.' });
  const concurso = await lerConcursoPorChave(String(cand.rows[0].concurso_id));
  if (!concurso || !concurso.pode_titulos) return res.status(403).json({ erro: 'O envio de títulos não está aberto neste período.' });
  const cnt = await pool.query('SELECT COUNT(*)::int n FROM titulos WHERE candidato_id=$1', [cand.rows[0].id]);
  if (cnt.rows[0].n >= 10) return res.status(400).json({ erro: 'Limite de 10 títulos por inscrição atingido.' });
  const buf = decodeB64(b.dataBase64);
  if (!buf) return res.status(400).json({ erro: 'Selecione um arquivo.' });
  const mime = mimeDe(buf);
  if (!mime) return res.status(400).json({ erro: 'Formato inválido. Envie PDF, JPG ou PNG.' });
  if (buf.length > 5 * 1024 * 1024) return res.status(400).json({ erro: 'Arquivo muito grande (máx. 5 MB).' });
  await pool.query('INSERT INTO titulos (candidato_id,tipo,filename,mime,dados,tamanho) VALUES ($1,$2,$3,$4,$5,$6)',
    [cand.rows[0].id, String(b.tipo || '').slice(0, 120), String(b.filename || 'arquivo').slice(0, 200), mime, buf, buf.length]);
  res.json({ ok: true });
});
app.post('/api/candidato/titulo/excluir', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const b = req.body || {};

  if (await ehPreview(req.body)) return res.status(403).json({ erro: 'Modo prévia (admin): apenas visualização. Ações ficam desativadas.' });
  const cpf = await autenticaCandidato(b);
  if (!cpf) return res.status(401).json({ erro: 'Sessão inválida. Entre novamente.' });
  const t = await pool.query('SELECT t.id, k.concurso_id FROM titulos t JOIN candidatos k ON k.id=t.candidato_id WHERE t.id=$1 AND k.cpf=$2', [parseInt(b.titulo_id), cpf]);
  if (!t.rows.length) return res.status(404).json({ erro: 'Título não encontrado.' });
  const concurso = await lerConcursoPorChave(String(t.rows[0].concurso_id));
  if (!concurso || !concurso.pode_titulos) return res.status(403).json({ erro: 'Fora do período de envio; não é possível remover.' });
  await pool.query('DELETE FROM titulos WHERE id=$1', [t.rows[0].id]);
  res.json({ ok: true });
});

app.post('/api/candidato/boleto', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const b = req.body || {};

  if (await ehPreview(req.body)) return res.status(403).json({ erro: 'Modo prévia (admin): apenas visualização. Ações ficam desativadas.' });
  const cpf = await autenticaCandidato(b);
  if (!cpf) return res.status(401).json({ erro: 'Sessão inválida. Entre novamente.' });
  const cand = await pool.query('SELECT * FROM candidatos WHERE id=$1 AND cpf=$2', [parseInt(b.inscricao_id), cpf]);
  if (!cand.rows.length) return res.status(404).json({ erro: 'Inscrição não encontrada.' });
  const c = cand.rows[0];
  if (c.status === 'pago') return res.status(400).json({ erro: 'Esta inscrição já está paga.' });
  if (c.isencao_status === 'pendente') return res.status(400).json({ erro: 'Seu pedido de isenção está em análise. Aguarde o resultado antes de gerar boleto.' });
  if (c.isencao_status === 'aprovada' || c.status === 'isento') return res.status(400).json({ erro: 'Sua isenção foi aprovada. Não há taxa a pagar.' });
  const concurso = await lerConcursoPorChave(String(c.concurso_id));
  if (!concurso) return res.status(404).json({ erro: 'Concurso não encontrado.' });
  if (concurso.gratuito || !(Number(concurso.taxa_valor) > 0)) return res.status(400).json({ erro: 'Esta inscrição é gratuita, não há boleto.' });
  // Prazo de pagamento encerrado: não gera boleto nem 2ª via.
  if (!pagamentoAberto(concurso.data_fim, concurso.dias_pagamento_extra)) {
    return res.status(400).json({ erro: 'O prazo para pagamento da inscrição está encerrado.' });
  }
  if (c.invoice_url) return res.json({ ok: true, invoice_url: c.invoice_url });
  if (concurso.pagamento_gateway !== 'bb' && !temAsaas) return res.status(400).json({ erro: 'Pagamento indisponível no momento. Tente mais tarde.' });
  try {
    const pay = await criarCobranca({ id: c.id, nome: c.nome, cpf: c.cpf, email: c.email, telefone: c.telefone, cargo: c.cargo, protocolo: c.protocolo }, concurso);
    await persistirPagamento(c.id, pay);
    res.json({ ok: true, invoice_url: pay.invoiceUrl });
  } catch (e) {
    res.status(500).json({ erro: 'Não foi possível gerar o boleto agora: ' + e.message });
  }
});
app.post('/api/candidato/laudo', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const b = req.body || {};

  if (await ehPreview(req.body)) return res.status(403).json({ erro: 'Modo prévia (admin): apenas visualização. Ações ficam desativadas.' });
  const cpf = await autenticaCandidato(b);
  if (!cpf) return res.status(401).json({ erro: 'Sessão inválida. Entre novamente.' });
  const cand = await pool.query('SELECT k.id, c.pede_laudo, c.laudo_inicio_dt, c.laudo_fim_dt FROM candidatos k LEFT JOIN concursos c ON c.id=k.concurso_id WHERE k.id=$1 AND k.cpf=$2', [parseInt(b.inscricao_id), cpf]);
  if (!cand.rows.length) return res.status(404).json({ erro: 'Inscrição não encontrada.' });
  if (!cand.rows[0].pede_laudo) return res.status(403).json({ erro: 'Este concurso não solicita laudo/condição especial.' });
  const jl = calcJanelaLaudo(true, cand.rows[0].laudo_inicio_dt, cand.rows[0].laudo_fim_dt, agoraBR());
  if (!jl.pode) return res.status(403).json({ erro: jl.status === 'antes' ? 'O prazo para envio do laudo ainda não abriu.' : 'O prazo para envio do laudo está encerrado.' });
  const cond = String(b.condicao_especial || '').trim().slice(0, 1000);
  if (b.dataBase64) {
    const buf = decodeB64(b.dataBase64);
    if (!buf) return res.status(400).json({ erro: 'Arquivo inválido.' });
    const mime = mimeDe(buf);
    if (!mime) return res.status(400).json({ erro: 'Envie PDF, JPG ou PNG.' });
    if (buf.length > 5 * 1024 * 1024) return res.status(400).json({ erro: 'Arquivo muito grande (máx. 5 MB).' });
    await pool.query('UPDATE candidatos SET condicao_especial=$1, laudo_mime=$2, laudo_dados=$3, laudo_nome=$4, pcd=TRUE WHERE id=$5',
      [cond, mime, buf, String(b.filename || 'laudo').slice(0, 200), cand.rows[0].id]);
  } else {
    await pool.query('UPDATE candidatos SET condicao_especial=$1 WHERE id=$2', [cond, cand.rows[0].id]);
  }
  res.json({ ok: true });
});
// Extrai o CPF do texto de uma página do cartão. Aceita formatado
// (000.000.000-00) ou 11 dígitos isolados (delimitados, pra nº de sala/data não
// grudar). Ambiguidade => null (vai pro relatório, nunca adivinha).
function acharCpfNoTexto(txt) {
  const s = String(txt || '');
  const fmt = s.match(/\d{3}\.\d{3}\.\d{3}-\d{2}/g);
  if (fmt) { const u = [...new Set(fmt.map((x) => x.replace(/\D/g, '')))]; if (u.length === 1) return u[0]; if (u.length > 1) return null; }
  const iso = s.match(/(?<!\d)\d{11}(?!\d)/g);
  if (iso) { const u = [...new Set(iso)]; if (u.length === 1) return u[0]; }
  return null;
}

// Processa um PDF de SALA (vários candidatos): separa por página, lê o CPF
// impresso de cada uma e guarda a página como o cartão daquele candidato.
// Lazy-require das libs de PDF: se falharem, só esta rota quebra, não o servidor.
app.post('/admin/concurso/:id/cartoes-pdf', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const cid = parseInt(req.params.id);
  const buf = decodeB64((req.body || {}).dataBase64);
  if (!buf) return res.status(400).json({ erro: 'Envie o PDF da sala.' });
  if (buf.slice(0, 4).toString('latin1') !== '%PDF') return res.status(400).json({ erro: 'O arquivo não é um PDF.' });
  if (buf.length > 60 * 1024 * 1024) return res.status(400).json({ erro: 'PDF muito grande (máx. 60 MB). Envie uma sala por vez.' });

  let PDFLib, pdfjs;
  try {
    PDFLib = require('pdf-lib');
  } catch (e) {
    return res.status(500).json({ erro: 'Biblioteca pdf-lib indisponível no servidor.' });
  }
  // pdfjs-dist muda o caminho do build entre versões. Tentamos os conhecidos.
  const caminhosPdfjs = [
    'pdfjs-dist/legacy/build/pdf.mjs',
    'pdfjs-dist/legacy/build/pdf.js',
    'pdfjs-dist/build/pdf.js',
    'pdfjs-dist/legacy/build/pdf',
    'pdfjs-dist',
  ];
  let ultimoErro = '';
  for (const cam of caminhosPdfjs) {
    try { pdfjs = require(cam); if (pdfjs) break; } catch (e) { ultimoErro = e.message; }
  }
  // Alguns builds exportam em .default
  if (pdfjs && pdfjs.default && !pdfjs.getDocument) pdfjs = pdfjs.default;
  if (!pdfjs || !pdfjs.getDocument) {
    return res.status(500).json({ erro: 'pdfjs indisponível (' + (ultimoErro || 'sem getDocument') + '). Avise o suporte.' });
  }

  try {
    // 1) Ler o texto (CPF) de cada página com pdfjs.
    const uint = new Uint8Array(buf);
    const doc = await pdfjs.getDocument({ data: uint, disableFontFace: true, useSystemFonts: false }).promise;
    const N = doc.numPages;
    if (N > 400) return res.status(400).json({ erro: 'PDF com muitas páginas (' + N + '). Envie uma sala por vez.' });
    const cpfs = [];
    for (let i = 1; i <= N; i++) {
      const page = await doc.getPage(i);
      const tc = await page.getTextContent();
      const txt = tc.items.map((x) => x.str).join(' ');
      cpfs.push(acharCpfNoTexto(txt));
    }

    // 2) Separar cada página e casar pelo CPF.
    const origem = await PDFLib.PDFDocument.load(buf);
    let casados = 0; const naoCasados = []; const usados = {};
    for (let p = 0; p < N; p++) {
      const cpf = cpfs[p];
      if (!cpf) { naoCasados.push({ pagina: p + 1, motivo: 'CPF não localizado na página' }); continue; }
      if (usados[cpf]) { naoCasados.push({ pagina: p + 1, cpf, motivo: 'CPF repetido em mais de uma página' }); continue; }
      const cand = await pool.query('SELECT id FROM candidatos WHERE concurso_id=$1 AND cpf=$2 LIMIT 1', [cid, cpf]);
      if (!cand.rows.length) { naoCasados.push({ pagina: p + 1, cpf, motivo: 'CPF não encontrado neste concurso' }); continue; }
      const novo = await PDFLib.PDFDocument.create();
      const [pg] = await novo.copyPages(origem, [p]);
      novo.addPage(pg);
      const bytes = Buffer.from(await novo.save());
      await pool.query('UPDATE candidatos SET cartao_mime=$1, cartao_dados=$2, cartao_nome=$3, cartao_em=now() WHERE id=$4',
        ['application/pdf', bytes, 'cartao_' + cpf + '.pdf', cand.rows[0].id]);
      usados[cpf] = true; casados++;
    }
    res.json({ ok: true, paginas: N, casados, nao_casados: naoCasados });
  } catch (e) {
    console.error('cartoes-pdf:', e.message);
    res.status(500).json({ erro: 'Falha ao processar o PDF: ' + e.message });
  }
});

// ---- Cartão-resposta -----------------------------------------
// Upload em massa: recebe uma lista de {filename, dataBase64}, casa cada arquivo
// ao candidato pelo CPF no NOME do arquivo (ex.: 25790278825.jpg). Quem não casar
// volta no relatório para resolução manual. Um arquivo = um candidato.
app.post('/admin/concurso/:id/cartoes', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const cid = parseInt(req.params.id);
  const arquivos = Array.isArray((req.body || {}).arquivos) ? req.body.arquivos : [];
  if (!arquivos.length) return res.status(400).json({ erro: 'Nenhum arquivo enviado.' });
  let casados = 0; const naoCasados = [];
  for (const a of arquivos) {
    const nome = String(a.filename || '');
    const semExt = nome.replace(/\.[^.]+$/, '');
    // Aceita o CPF de duas formas: 11 dígitos isolados (delimitados por não-dígitos,
    // pra o 01 da sala não grudar no CPF), ou formatado 000.000.000-00.
    const cands = [];
    (semExt.match(/(?<!\d)\d{11}(?!\d)/g) || []).forEach((g) => cands.push(g));
    (semExt.match(/\d{3}\.\d{3}\.\d{3}-\d{2}/g) || []).forEach((g) => cands.push(g.replace(/\D/g, '')));
    const unicos = [...new Set(cands)];
    if (unicos.length !== 1) {
      naoCasados.push({ arquivo: nome, motivo: cands.length ? 'Mais de um CPF no nome (ambíguo)' : 'Sem CPF válido no nome do arquivo' });
      continue;
    }
    const cpf = unicos[0];
    const buf = decodeB64(a.dataBase64);
    const mime = buf && mimeDe(buf);
    if (!buf || !mime) { naoCasados.push({ arquivo: nome, motivo: 'Arquivo inválido (use PDF, JPG ou PNG)' }); continue; }
    if (buf.length > 8 * 1024 * 1024) { naoCasados.push({ arquivo: nome, motivo: 'Arquivo maior que 8 MB' }); continue; }
    const cand = await pool.query('SELECT id FROM candidatos WHERE concurso_id=$1 AND cpf=$2 LIMIT 1', [cid, cpf]);
    if (!cand.rows.length) { naoCasados.push({ arquivo: nome, cpf, motivo: 'CPF não encontrado neste concurso' }); continue; }
    await pool.query('UPDATE candidatos SET cartao_mime=$1, cartao_dados=$2, cartao_nome=$3, cartao_em=now() WHERE id=$4',
      [mime, buf, nome.slice(0, 200), cand.rows[0].id]);
    casados++;
  }
  res.json({ ok: true, casados, nao_casados: naoCasados });
});
// Associação manual de um cartão a um candidato (para os que não casaram).
app.post('/admin/candidato/:id/cartao', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const id = parseInt(req.params.id);
  const buf = decodeB64((req.body || {}).dataBase64);
  const mime = buf && mimeDe(buf);
  if (!buf || !mime) return res.status(400).json({ erro: 'Arquivo inválido (PDF, JPG ou PNG).' });
  if (buf.length > 8 * 1024 * 1024) return res.status(400).json({ erro: 'Arquivo maior que 8 MB.' });
  const r = await pool.query('UPDATE candidatos SET cartao_mime=$1, cartao_dados=$2, cartao_nome=$3, cartao_em=now() WHERE id=$4',
    [mime, buf, String((req.body || {}).filename || 'cartao').slice(0, 200), id]);
  if (!r.rowCount) return res.status(404).json({ erro: 'Candidato não encontrado.' });
  res.json({ ok: true });
});
// Situação dos cartões de um concurso (quantos têm, quantos faltam).
app.get('/admin/concurso/:id/cartoes.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ com: 0, sem: 0, faltando: [] });
  const cid = parseInt(req.params.id);
  const { rows } = await pool.query(`SELECT id, nome, cpf, cargo, protocolo, (cartao_dados IS NOT NULL) AS tem_cartao
    FROM candidatos WHERE concurso_id=$1 ORDER BY nome`, [cid]);
  const com = rows.filter((r) => r.tem_cartao).length;
  res.json({ com, sem: rows.length - com, total: rows.length,
    faltando: rows.filter((r) => !r.tem_cartao).map((r) => ({ id: r.id, nome: r.nome, cpf: r.cpf, cargo: r.cargo, protocolo: r.protocolo })) });
});
// Candidato baixa o próprio cartão.
app.get('/api/candidato/cartao/:id', async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const cpf = await autenticaCandidato({ cpf: req.query.cpf, senha: req.query.senha });
  if (!cpf) return res.status(401).send('Sessão inválida.');
  const { rows } = await pool.query('SELECT cartao_mime, cartao_dados, cartao_nome FROM candidatos WHERE id=$1 AND cpf=$2', [parseInt(req.params.id), cpf]);
  if (!rows.length || !rows[0].cartao_dados) return res.status(404).send('Sem cartão.');
  res.setHeader('Content-Type', rows[0].cartao_mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', 'inline; filename="cartao-resposta"');
  res.send(rows[0].cartao_dados);
});
// Admin baixa o cartão de um candidato (conferência).
app.get('/admin/candidato/:id/cartao', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const { rows } = await pool.query('SELECT cartao_mime, cartao_dados FROM candidatos WHERE id=$1', [parseInt(req.params.id)]);
  if (!rows.length || !rows[0].cartao_dados) return res.status(404).send('Sem cartão.');
  res.setHeader('Content-Type', rows[0].cartao_mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', 'inline; filename="cartao-resposta"');
  res.send(rows[0].cartao_dados);
});

app.get('/api/candidato/laudo/:id', async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const cpf = await autenticaCandidato({ cpf: req.query.cpf, senha: req.query.senha });
  if (!cpf) return res.status(401).send('Sessão inválida.');
  const { rows } = await pool.query('SELECT laudo_mime, laudo_dados, laudo_nome FROM candidatos WHERE id=$1 AND cpf=$2', [parseInt(req.params.id), cpf]);
  if (!rows.length || !rows[0].laudo_dados) return res.status(404).send('Sem laudo.');
  res.setHeader('Content-Type', rows[0].laudo_mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', dispo('inline', rows[0].laudo_nome || 'laudo'));
  res.send(rows[0].laudo_dados);
});
// ---- Análise PcD (laudo de deficiência) ---------------------
// Lista os candidatos PcD de um concurso, com o laudo e o status da análise.
// Relatório CSV: resultado da análise PcD (deferidos, indeferidos e motivos).
app.get('/admin/concurso/:id/pcd.csv', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const cid = parseInt(req.params.id);
  const ct = await pool.query('SELECT titulo FROM concursos WHERE id=$1', [cid]);
  const titulo = (ct.rows[0] && ct.rows[0].titulo) || 'concurso';
  const { rows } = await pool.query(`SELECT nome, cpf, cargo, protocolo, condicao_especial,
      pcd_status, pcd_obs, (laudo_dados IS NOT NULL) AS tem_laudo,
      to_char(pcd_analise_em,'DD/MM/YYYY HH24:MI') AS analise_em
    FROM candidatos WHERE concurso_id=$1 AND (pcd=TRUE OR pcd_status IS NOT NULL) ORDER BY
      CASE COALESCE(pcd_status,'pendente') WHEN 'pendente' THEN 0 WHEN 'deferido' THEN 1 ELSE 2 END, nome`, [cid]);
  const statusTxt = (s) => s === 'deferido' ? 'DEFERIDO' : s === 'indeferido' ? 'INDEFERIDO' : 'PENDENTE';
  const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const cab = ['Nome', 'CPF', 'Cargo', 'Protocolo', 'Condição declarada', 'Laudo enviado', 'Resultado', 'Motivo/Observação', 'Analisado em'];
  const linhas = rows.map((r) => [r.nome, r.cpf, r.cargo, r.protocolo, r.condicao_especial,
    r.tem_laudo ? 'Sim' : 'Não', statusTxt(r.pcd_status), r.pcd_obs, r.analise_em].map(esc).join(';'));
  const csv = '\uFEFF' + [cab.map(esc).join(';'), ...linhas].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="pcd_' + slugify(titulo) + '.csv"');
  res.send(csv);
});
app.get('/admin/concurso/:id/pcd.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ pcd: [] });
  const { rows } = await pool.query(`SELECT id, nome, cpf, cargo, protocolo, condicao_especial,
      pcd_status, pcd_obs, (laudo_dados IS NOT NULL) AS tem_laudo, laudo_nome,
      to_char(pcd_analise_em,'DD/MM/YYYY HH24:MI') AS analise_em
    FROM candidatos WHERE concurso_id=$1 AND (pcd=TRUE OR pcd_status IS NOT NULL) ORDER BY
      CASE COALESCE(pcd_status,'pendente') WHEN 'pendente' THEN 0 WHEN 'deferido' THEN 1 ELSE 2 END, nome`, [parseInt(req.params.id)]);
  res.json({ pcd: rows });
});
// Defere ou indefere a condição de PcD. Indeferir NÃO exclui o candidato:
// ele segue inscrito, só deixa de concorrer às vagas reservadas.
app.post('/admin/candidato/:id/pcd', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const id = parseInt(req.params.id);
  const decisao = String((req.body || {}).decisao || '');
  const obs = String((req.body || {}).obs || '').trim().slice(0, 500);
  if (!['deferir', 'indeferir', 'reabrir'].includes(decisao)) return res.status(400).json({ erro: 'Decisão inválida.' });
  if (decisao === 'reabrir') {
    // Volta para pendente. Mantém a marca pcd=TRUE para reaparecer na fila.
    await pool.query("UPDATE candidatos SET pcd_status=NULL, pcd_obs=NULL, pcd_analise_em=NULL, pcd=TRUE WHERE id=$1", [id]);
    return res.json({ ok: true, status: 'pendente' });
  }
  const novoStatus = decisao === 'deferir' ? 'deferido' : 'indeferido';
  // Indeferido perde a marca de PcD (não concorre à reserva); deferido mantém.
  const novoPcd = decisao === 'deferir';
  await pool.query('UPDATE candidatos SET pcd_status=$1, pcd_obs=$2, pcd_analise_em=now(), pcd=$3 WHERE id=$4',
    [novoStatus, obs, novoPcd, id]);
  res.json({ ok: true, status: novoStatus });
});

app.get('/admin/candidato/:id/laudo', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const { rows } = await pool.query('SELECT laudo_mime, laudo_dados, laudo_nome FROM candidatos WHERE id=$1', [parseInt(req.params.id)]);
  if (!rows.length || !rows[0].laudo_dados) return res.status(404).send('Sem laudo.');
  res.setHeader('Content-Type', rows[0].laudo_mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', dispo('inline', rows[0].laudo_nome || 'laudo'));
  res.send(rows[0].laudo_dados);
});

// ---- Isenção de taxa ----------------------------------------
// Candidato envia (ou reenvia) o comprovante de isenção pela Área do Candidato.
app.post('/api/candidato/isencao', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const b = req.body || {};

  if (await ehPreview(req.body)) return res.status(403).json({ erro: 'Modo prévia (admin): apenas visualização. Ações ficam desativadas.' });
  const cpf = await autenticaCandidato(b);
  if (!cpf) return res.status(401).json({ erro: 'Sessão inválida. Entre novamente.' });
  const cand = await pool.query(`SELECT k.id, k.isencao_status, c.pede_isencao, c.isencao_inicio_dt, c.isencao_fim_dt
    FROM candidatos k LEFT JOIN concursos c ON c.id=k.concurso_id WHERE k.id=$1 AND k.cpf=$2`, [parseInt(b.inscricao_id), cpf]);
  if (!cand.rows.length) return res.status(404).json({ erro: 'Inscrição não encontrada.' });
  const cr = cand.rows[0];
  if (!cr.pede_isencao) return res.status(403).json({ erro: 'Este concurso não oferece isenção de taxa.' });
  if (cr.isencao_status === 'aprovada') return res.status(400).json({ erro: 'Sua isenção já foi aprovada.' });
  if (cr.isencao_status === 'negada') return res.status(400).json({ erro: 'Sua isenção foi analisada e negada. Efetue o pagamento pela Área do Candidato.' });
  const jan = calcTitulos(true, cr.isencao_inicio_dt, cr.isencao_fim_dt, agoraBR());
  if (!jan.pode) return res.status(403).json({ erro: jan.status === 'antes' ? 'O prazo para envio da comprovação ainda não abriu.' : 'O prazo para envio da comprovação está encerrado.' });
  const buf = decodeB64(b.dataBase64);
  if (!buf) return res.status(400).json({ erro: 'Selecione o arquivo da comprovação.' });
  const mime = mimeDe(buf);
  if (!mime) return res.status(400).json({ erro: 'Envie PDF, JPG ou PNG.' });
  if (buf.length > 5 * 1024 * 1024) return res.status(400).json({ erro: 'Arquivo muito grande (máx. 5 MB).' });
  const motivo = String(b.isencao_motivo || '').trim().slice(0, 300);
  await pool.query(`UPDATE candidatos SET quer_isencao=TRUE, isencao_status='pendente', status='isencao_pendente',
    isencao_motivo=COALESCE(NULLIF($1,''), isencao_motivo), isencao_doc_mime=$2, isencao_doc_dados=$3, isencao_doc_nome=$4
    WHERE id=$5`, [motivo, mime, buf, String(b.filename || 'comprovante').slice(0, 200), cr.id]);
  res.json({ ok: true });
});
// Candidato baixa o próprio comprovante enviado
app.get('/api/candidato/isencao/:id', async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const cpf = await autenticaCandidato({ cpf: req.query.cpf, senha: req.query.senha });
  if (!cpf) return res.status(401).send('Sessão inválida.');
  const { rows } = await pool.query('SELECT isencao_doc_mime, isencao_doc_dados, isencao_doc_nome FROM candidatos WHERE id=$1 AND cpf=$2', [parseInt(req.params.id), cpf]);
  if (!rows.length || !rows[0].isencao_doc_dados) return res.status(404).send('Sem comprovante.');
  res.setHeader('Content-Type', rows[0].isencao_doc_mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', dispo('inline', rows[0].isencao_doc_nome || 'comprovante'));
  res.send(rows[0].isencao_doc_dados);
});
// Admin baixa o comprovante para analisar
app.get('/admin/candidato/:id/isencao', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const { rows } = await pool.query('SELECT isencao_doc_mime, isencao_doc_dados, isencao_doc_nome FROM candidatos WHERE id=$1', [parseInt(req.params.id)]);
  if (!rows.length || !rows[0].isencao_doc_dados) return res.status(404).send('Sem comprovante.');
  res.setHeader('Content-Type', rows[0].isencao_doc_mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', dispo('inline', rows[0].isencao_doc_nome || 'comprovante'));
  res.send(rows[0].isencao_doc_dados);
});
// Admin aprova ou nega. Negada = gera o boleto para o candidato pagar.
app.post('/admin/candidato/:id/isencao', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const id = parseInt(req.params.id);
  const decisao = String((req.body || {}).decisao || '');
  const obs = String((req.body || {}).obs || '').trim().slice(0, 500);
  if (!['aprovar', 'negar'].includes(decisao)) return res.status(400).json({ erro: 'Decisão inválida.' });
  const cand = await pool.query('SELECT * FROM candidatos WHERE id=$1', [id]);
  if (!cand.rows.length) return res.status(404).json({ erro: 'Candidato não encontrado.' });
  const k = cand.rows[0];

  if (decisao === 'aprovar') {
    await pool.query("UPDATE candidatos SET isencao_status='aprovada', status='isento', isencao_obs=$1, isencao_analise_em=now() WHERE id=$2", [obs, id]);
    return res.json({ ok: true, status: 'isento' });
  }
  // Negada: agora sim cobramos. Gera o boleto como numa inscrição normal.
  const concurso = await lerConcursoPorChave(String(k.concurso_id));
  const cobrar = concurso && !concurso.gratuito && Number(concurso.taxa_valor) > 0 && (concurso.pagamento_gateway === 'bb' || temAsaas);
  if (!cobrar) {
    await pool.query("UPDATE candidatos SET isencao_status='negada', status='inscrito', isencao_obs=$1, isencao_analise_em=now() WHERE id=$2", [obs, id]);
    return res.json({ ok: true, status: 'inscrito', boleto: false });
  }
  try {
    const pay = await criarCobranca({ id: k.id, nome: k.nome, cpf: k.cpf, email: k.email, telefone: k.telefone, cargo: k.cargo, protocolo: k.protocolo }, concurso);
    await persistirPagamento(id, pay);
    await pool.query("UPDATE candidatos SET isencao_status='negada', status='aguardando_pagamento', isencao_obs=$1, isencao_analise_em=now() WHERE id=$2", [obs, id]);
    return res.json({ ok: true, status: 'aguardando_pagamento', boleto: true, invoiceUrl: pay.invoiceUrl });
  } catch (e) {
    await pool.query("UPDATE candidatos SET isencao_status='negada', status='aguardando_pagamento', isencao_obs=$1, isencao_analise_em=now() WHERE id=$2", [obs, id]);
    return res.json({ ok: true, status: 'aguardando_pagamento', boleto: false, avisoPagamento: true });
  }
});
app.post('/api/candidato/recurso', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const b = req.body || {};

  if (await ehPreview(req.body)) return res.status(403).json({ erro: 'Modo prévia (admin): apenas visualização. Ações ficam desativadas.' });
  const cpf = await autenticaCandidato(b);
  if (!cpf) return res.status(401).json({ erro: 'Sessão inválida. Entre novamente.' });
  const cand = await pool.query('SELECT id, concurso_id FROM candidatos WHERE id=$1 AND cpf=$2', [parseInt(b.inscricao_id), cpf]);
  if (!cand.rows.length) return res.status(404).json({ erro: 'Inscrição não encontrada.' });
  const fase = await pool.query('SELECT * FROM recurso_fases WHERE id=$1 AND concurso_id=$2', [parseInt(b.fase_id), cand.rows[0].concurso_id]);
  if (!fase.rows.length) return res.status(404).json({ erro: 'Fase de recurso não encontrada.' });
  const cf = calcFase(fase.rows[0].abertura, fase.rows[0].fechamento, agoraBR());
  if (!cf.pode) return res.status(403).json({ erro: 'O prazo desta fase de recurso não está aberto.' });
  const texto = String(b.texto || '').trim();
  if (texto.length < 5) return res.status(400).json({ erro: 'Escreva o texto do recurso.' });
  const fz = fase.rows[0];
  let questao = null;
  if (fz.por_questao) {
    questao = parseInt(b.questao);
    const maxQ = parseInt(fz.num_questoes) || 200;
    if (!questao || questao < 1 || questao > maxQ) return res.status(400).json({ erro: 'Informe o número da questão' + (fz.num_questoes ? ' (de 1 a ' + maxQ + ')' : '') + '.' });
  }
  let mime = null, buf = null, nome = null;
  if (b.dataBase64) {
    buf = decodeB64(b.dataBase64);
    if (!buf) return res.status(400).json({ erro: 'Anexo inválido.' });
    mime = mimeDe(buf);
    if (!mime) return res.status(400).json({ erro: 'Anexo deve ser PDF, JPG ou PNG.' });
    if (buf.length > 5 * 1024 * 1024) return res.status(400).json({ erro: 'Anexo muito grande (máx. 5 MB).' });
    nome = String(b.filename || 'anexo').slice(0, 200);
  }
  // Um recurso por questão (fase por questão) ou um por fase. Trava por candidato para evitar envio duplo simultâneo.
  const cli = await pool.connect();
  try {
    await cli.query('BEGIN');
    await cli.query('SELECT pg_advisory_xact_lock(424242, $1)', [cand.rows[0].id]);
    const ja = await cli.query('SELECT id FROM recursos WHERE candidato_id=$1 AND fase_id=$2' + (fz.por_questao ? ' AND questao=$3' : ''),
      fz.por_questao ? [cand.rows[0].id, fz.id, questao] : [cand.rows[0].id, fz.id]);
    if (ja.rows.length) {
      await cli.query('ROLLBACK');
      return res.status(409).json({ erro: fz.por_questao ? ('Você já enviou recurso para a questão ' + questao + ' nesta fase. Só é permitido um recurso por questão.') : 'Você já enviou um recurso nesta fase. Só é permitido um recurso por fase.' });
    }
    await cli.query('INSERT INTO recursos (concurso_id,fase_id,candidato_id,texto,anexo_mime,anexo_dados,anexo_nome,questao) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
      [cand.rows[0].concurso_id, fz.id, cand.rows[0].id, texto.slice(0, 5000), mime, buf, nome, questao]);
    await cli.query('COMMIT');
  } catch (e) { await cli.query('ROLLBACK').catch(() => {}); throw e; } finally { cli.release(); }
  res.json({ ok: true });
});
app.get('/api/candidato/recurso/:id/anexo', async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const cpf = await autenticaCandidato({ cpf: req.query.cpf, senha: req.query.senha });
  if (!cpf) return res.status(401).send('Sessão inválida.');
  const { rows } = await pool.query('SELECT r.anexo_mime, r.anexo_dados, r.anexo_nome FROM recursos r JOIN candidatos k ON k.id=r.candidato_id WHERE r.id=$1 AND k.cpf=$2', [parseInt(req.params.id), cpf]);
  if (!rows.length || !rows[0].anexo_dados) return res.status(404).send('Sem anexo.');
  res.setHeader('Content-Type', rows[0].anexo_mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', dispo('inline', rows[0].anexo_nome || 'anexo'));
  res.send(rows[0].anexo_dados);
});
app.get('/api/candidato/recurso/:id/resposta-anexo', async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const cpf = await autenticaCandidato({ cpf: req.query.cpf, senha: req.query.senha });
  if (!cpf) return res.status(401).send('Sessão inválida.');
  const { rows } = await pool.query('SELECT r.resp_anexo_mime, r.resp_anexo_dados, r.resp_anexo_nome, f.divulgacao FROM recursos r JOIN candidatos k ON k.id=r.candidato_id LEFT JOIN recurso_fases f ON f.id=r.fase_id WHERE r.id=$1 AND k.cpf=$2', [parseInt(req.params.id), cpf]);
  if (!rows.length || !rows[0].resp_anexo_dados || !respDivulgada(rows[0].divulgacao)) return res.status(404).send('Sem anexo.');
  res.setHeader('Content-Type', rows[0].resp_anexo_mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', dispo('inline', rows[0].resp_anexo_nome || 'anexo'));
  res.send(rows[0].resp_anexo_dados);
});

// ---- Recursos: admin (banca) -------------------------------
app.get('/admin/recurso-fases.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ fases: [] });
  const cid = parseInt(req.query.concurso) || 0;
  const { rows } = await pool.query(`SELECT f.id,f.nome,f.abertura,f.fechamento,f.divulgacao,f.por_questao,f.num_questoes,
      (SELECT count(*) FROM recursos r WHERE r.fase_id=f.id)::int AS total,
      (SELECT count(*) FROM recursos r WHERE r.fase_id=f.id AND r.status='pendente')::int AS pendentes
    FROM recurso_fases f WHERE f.concurso_id=$1 ORDER BY f.id`, [cid]);
  const agora = agoraBR();
  res.json({ fases: rows.map((r) => ({ ...r, status: calcFase(r.abertura, r.fechamento, agora).status, divulgada: respDivulgada(r.divulgacao, agora) })) });
});
app.post('/admin/recurso-fase', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const b = req.body || {};
  const cid = parseInt(b.concurso_id) || 0;
  const nome = String(b.nome || '').trim().slice(0, 160);
  const ab = String(b.abertura || '').trim().slice(0, 16) || null;
  const fe = String(b.fechamento || '').trim().slice(0, 16) || null;
  if (!cid) return res.status(400).json({ erro: 'Selecione o concurso.' });
  if (!nome) return res.status(400).json({ erro: 'Informe o nome da fase.' });
  const dv = String(b.divulgacao || '').trim().slice(0, 16) || null;
  const pq = !!b.por_questao; const nq = parseInt(b.num_questoes) || null;
  if (b.id) { await pool.query('UPDATE recurso_fases SET nome=$1,abertura=$2,fechamento=$3,divulgacao=$4,por_questao=$5,num_questoes=$6 WHERE id=$7', [nome, ab, fe, dv, pq, nq, b.id]); return res.json({ ok: true, id: b.id }); }
  const r = await pool.query('INSERT INTO recurso_fases (concurso_id,nome,abertura,fechamento,divulgacao,por_questao,num_questoes) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id', [cid, nome, ab, fe, dv, pq, nq]);
  res.json({ ok: true, id: r.rows[0].id });
});
// Publica agora (todas as respostas da fase de uma vez) ou volta a ocultar.
app.post('/admin/recurso-fase/:id/divulgar', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const ocultar = (req.body || {}).acao === 'ocultar';
  await pool.query('UPDATE recurso_fases SET divulgacao=$1 WHERE id=$2', [ocultar ? null : agoraBR(), parseInt(req.params.id)]);
  res.json({ ok: true });
});
app.delete('/admin/recurso-fase/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  await pool.query('DELETE FROM recursos WHERE fase_id=$1', [req.params.id]);
  await pool.query('DELETE FROM recurso_fases WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});
app.get('/admin/recursos.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ recursos: [] });
  const cid = parseInt(req.query.concurso) || 0;
  const params = [cid]; let filtro = '';
  if (req.query.fase) { params.push(parseInt(req.query.fase)); filtro += ' AND r.fase_id=$' + params.length; }
  if (req.query.status) { params.push(req.query.status); filtro += ' AND r.status=$' + params.length; }
  const { rows } = await pool.query(`SELECT r.id, r.texto, r.status, r.resposta, r.criado_em, r.respondido_em, r.anexo_nome, (r.anexo_dados IS NOT NULL) AS tem_anexo,
      r.resp_anexo_nome, (r.resp_anexo_dados IS NOT NULL) AS tem_resp_anexo,
      r.candidato_id, (k.cartao_dados IS NOT NULL) AS tem_cartao,
      k.nome AS candidato, k.cpf, k.protocolo, f.nome AS fase_nome, r.questao, r.fase_id,
      (SELECT count(*) FROM recursos r2 WHERE r2.candidato_id=r.candidato_id AND r2.fase_id=r.fase_id
         AND (CASE WHEN f.por_questao THEN r2.questao IS NOT DISTINCT FROM r.questao ELSE TRUE END))::int AS repeticoes
    FROM recursos r JOIN candidatos k ON k.id=r.candidato_id LEFT JOIN recurso_fases f ON f.id=r.fase_id
    WHERE r.concurso_id=$1${filtro} ORDER BY r.questao NULLS LAST, r.id DESC`, params);
  res.json({ recursos: rows });
});
app.post('/admin/recurso/:id/responder', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const b = req.body || {};
  const status = ['deferido', 'indeferido', 'pendente'].includes(b.status) ? b.status : 'pendente';
  const resposta = String(b.resposta || '').trim().slice(0, 5000);
  const id = parseInt(req.params.id);
  await pool.query('UPDATE recursos SET status=$1, resposta=$2, respondido_em=now() WHERE id=$3', [status, resposta, id]);

  // Anexo da banca (opcional). Três caminhos: remover, puxar o cartão do candidato, ou arquivo enviado.
  if (b.remover_anexo) {
    await pool.query('UPDATE recursos SET resp_anexo_mime=NULL, resp_anexo_dados=NULL, resp_anexo_nome=NULL WHERE id=$1', [id]);
  } else if (b.usar_cartao) {
    const c = await pool.query(`SELECT k.cartao_mime, k.cartao_dados, k.cpf FROM recursos r JOIN candidatos k ON k.id=r.candidato_id WHERE r.id=$1`, [id]);
    if (!c.rows.length || !c.rows[0].cartao_dados) return res.status(404).json({ erro: 'Este candidato ainda não tem cartão-resposta no sistema.' });
    await pool.query('UPDATE recursos SET resp_anexo_mime=$1, resp_anexo_dados=$2, resp_anexo_nome=$3 WHERE id=$4',
      [c.rows[0].cartao_mime || 'application/pdf', c.rows[0].cartao_dados, 'cartao-resposta-' + (c.rows[0].cpf || '') + '.pdf', id]);
  } else if (b.dataBase64) {
    const buf = decodeB64(b.dataBase64);
    if (!buf) return res.status(400).json({ erro: 'Anexo inválido.' });
    const mime = mimeDe(buf);
    if (!mime) return res.status(400).json({ erro: 'Anexo deve ser PDF, JPG ou PNG.' });
    if (buf.length > 10 * 1024 * 1024) return res.status(400).json({ erro: 'Anexo muito grande (máx. 10 MB).' });
    await pool.query('UPDATE recursos SET resp_anexo_mime=$1, resp_anexo_dados=$2, resp_anexo_nome=$3 WHERE id=$4',
      [mime, buf, String(b.filename || 'resposta').slice(0, 200), id]);
  }
  res.json({ ok: true });
});
app.get('/admin/recurso/:id/resposta-anexo', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const { rows } = await pool.query('SELECT resp_anexo_mime, resp_anexo_dados, resp_anexo_nome FROM recursos WHERE id=$1', [parseInt(req.params.id)]);
  if (!rows.length || !rows[0].resp_anexo_dados) return res.status(404).send('Sem anexo.');
  res.setHeader('Content-Type', rows[0].resp_anexo_mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', dispo('inline', rows[0].resp_anexo_nome || 'anexo'));
  res.send(rows[0].resp_anexo_dados);
});
app.get('/admin/recurso/:id/anexo', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const { rows } = await pool.query('SELECT anexo_mime, anexo_dados, anexo_nome FROM recursos WHERE id=$1', [parseInt(req.params.id)]);
  if (!rows.length || !rows[0].anexo_dados) return res.status(404).send('Sem anexo.');
  res.setHeader('Content-Type', rows[0].anexo_mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', dispo('inline', rows[0].anexo_nome || 'anexo'));
  res.send(rows[0].anexo_dados);
});

// ---- Webhook ASAAS -----------------------------------------
app.post('/webhook/asaas', async (req, res) => {
  const token = process.env.ASAAS_WEBHOOK_TOKEN;
  if (token && req.headers['asaas-access-token'] !== token) return res.status(401).json({ erro: 'token inválido' });
  try {
    const { event, payment } = req.body || {};
    if (pool && payment && (event === 'PAYMENT_CONFIRMED' || event === 'PAYMENT_RECEIVED')) {
      await pool.query("UPDATE candidatos SET status='pago' WHERE asaas_payment_id=$1 OR protocolo=$2", [payment.id, payment.externalReference || '']);
    }
  } catch (e) { console.error('Webhook erro:', e.message); }
  res.json({ ok: true });
});

// ---- Painel (senha) ----------------------------------------
// Content-Disposition seguro: nomes de arquivo de candidatos podem ter acentos "decompostos" (Mac/iPhone),
// travessões, emojis ou aspas, que o Node recusa no cabeçalho (erro 500). Manda um nome ASCII + o nome real em UTF-8.
function dispo(tipo, nome) {
  const n = String(nome || 'arquivo').normalize('NFC').replace(/[\r\n"]/g, ' ').trim().slice(0, 180) || 'arquivo';
  const ascii = n.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x20-\x7e]/g, '_').replace(/[\\;]/g, '_');
  return tipo + '; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(n).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
}
// ---- Acesso ao painel: senha mestra (todas as empresas) ou usuário de uma empresa ----
// Senha mestra = ADMIN_PASSWORD (qualquer usuário). Usuários de empresa ficam na tabela admin_usuarios
// e só enxergam/alteram o que é da própria empresa (checado aqui, antes de qualquer rota /admin).
const cacheAdmin = new Map(); // "login:senha" -> { ate, usuario }
async function admTabela() {
  await pool.query(`CREATE TABLE IF NOT EXISTS admin_usuarios (id SERIAL PRIMARY KEY, login TEXT UNIQUE, nome TEXT, senha_hash TEXT,
    empresa_id INT, ativo BOOLEAN DEFAULT TRUE, criado_em TIMESTAMPTZ DEFAULT now(), ultimo_acesso TIMESTAMPTZ)`);
}
async function identificarAdmin(req) {
  const porCookie = await adminPorCookie(req).catch(() => null);
  if (porCookie) return porCookie;
  const senha = process.env.ADMIN_PASSWORD;
  const [, b64] = (req.headers.authorization || '').split(' ');
  const txt = Buffer.from(b64 || '', 'base64').toString();
  const i = txt.indexOf(':'); if (i < 0) return null;
  const login = txt.slice(0, i).trim().toLowerCase(), pass = txt.slice(i + 1);
  if (senha && pass === senha) return { master: true, nome: 'Administrador geral', empresa_id: null };
  if (!pool || !login || !pass) return null;
  const k = login + ':' + pass, c = cacheAdmin.get(k);
  if (c && c.ate > Date.now()) return c.usuario;
  await admTabela();
  const q = await pool.query('SELECT id, nome, senha_hash, empresa_id, ativo FROM admin_usuarios WHERE login=$1', [login]);
  const u = q.rows[0];
  if (!u || !u.ativo || !u.empresa_id || !verificaSenha(pass, u.senha_hash)) return null;
  const usuario = { master: false, id: u.id, nome: u.nome || login, login, empresa_id: u.empresa_id };
  cacheAdmin.set(k, { ate: Date.now() + 60e3, usuario });
  pool.query('UPDATE admin_usuarios SET ultimo_acesso=now() WHERE id=$1', [u.id]).catch(() => {});
  return usuario;
}
// SQL que devolve a empresa dona de cada tipo de registro
const DONO = {
  empresa: 'SELECT id AS e FROM empresas WHERE id=$1',
  concurso: 'SELECT empresa_id AS e FROM concursos WHERE id=$1',
  candidato: 'SELECT c.empresa_id AS e FROM candidatos k JOIN concursos c ON c.id=k.concurso_id WHERE k.id=$1',
  fase: 'SELECT c.empresa_id AS e FROM recurso_fases f JOIN concursos c ON c.id=f.concurso_id WHERE f.id=$1',
  recurso: 'SELECT c.empresa_id AS e FROM recursos r JOIN concursos c ON c.id=r.concurso_id WHERE r.id=$1',
  titulo: 'SELECT c.empresa_id AS e FROM titulos t JOIN candidatos k ON k.id=t.candidato_id JOIN concursos c ON c.id=k.concurso_id WHERE t.id=$1',
  pergunta: 'SELECT c.empresa_id AS e FROM form_perguntas p JOIN concursos c ON c.id=p.concurso_id WHERE p.id=$1',
  etapa: 'SELECT c.empresa_id AS e FROM etapas t JOIN concursos c ON c.id=t.concurso_id WHERE t.id=$1',
  arquivo: 'SELECT c.empresa_id AS e FROM etapa_arquivos a JOIN etapas t ON t.id=a.etapa_id JOIN concursos c ON c.id=t.concurso_id WHERE a.id=$1',
  documento: 'SELECT c.empresa_id AS e FROM documentos d JOIN concursos c ON c.id=d.concurso_id WHERE d.id=$1',
  escola: 'SELECT c.empresa_id AS e FROM escolas s JOIN concursos c ON c.id=s.concurso_id WHERE s.id=$1',
  sala: 'SELECT c.empresa_id AS e FROM salas a JOIN escolas s ON s.id=a.escola_id JOIN concursos c ON c.id=s.concurso_id WHERE a.id=$1',
  questao: 'SELECT COALESCE(q.empresa_id, c.empresa_id) AS e FROM questoes q LEFT JOIN concursos c ON c.id=q.concurso_id WHERE q.id=$1',
  prova: 'SELECT c.empresa_id AS e FROM provas_online p JOIN concursos c ON c.id=p.concurso_id WHERE p.id=$1',
  banca: 'SELECT empresa_id AS e FROM red_bancas WHERE id=$1',
  texto: 'SELECT b.empresa_id AS e FROM red_textos t JOIN red_bancas b ON b.id=t.banca_id WHERE t.id=$1',
  correcao: 'SELECT b.empresa_id AS e FROM red_correcoes r JOIN red_bancas b ON b.id=r.banca_id WHERE r.id=$1',
  professor: 'SELECT empresa_id AS e FROM professores WHERE id=$1',
  vista: 'SELECT empresa_id AS e FROM vista_conjuntos WHERE id=$1',
};
async function ehDaEmpresa(tipo, ids, emp) {
  const lista = (Array.isArray(ids) ? ids : [ids]).map((x) => parseInt(x)).filter((x) => x > 0);
  for (const id of lista) {
    const q = await pool.query(DONO[tipo], [id]).catch(() => ({ rows: [] }));
    if (!q.rows.length || Number(q.rows[0].e) !== Number(emp)) return false;
  }
  return true;
}
// Rotas /admin liberadas para usuário de empresa, com o tipo do :id do caminho (null = sem id).
const ROTAS_EMPRESA = [
  [/^\/admin$/, null], [/^\/admin\/eu\.json$/, null], [/^\/admin\/empresas\.json$/, null],
  [/^\/admin\/empresa$/, null], [/^\/admin\/empresa\/(\d+)\/logo$/, 'empresa'],
  [/^\/admin\/concursos\.json$/, null], [/^\/admin\/concurso$/, null], [/^\/admin\/concurso\/(\d+)(\/.*)?$/, 'concurso'],
  [/^\/admin\/(?:inscrito|candidato|cobranca)\/(\d+)(\/.*)?$/, 'candidato'],
  [/^\/admin\/(?:recurso-fases\.json|recursos\.json|recursos\/anexos\.zip|inscritos\.json|inscritos\.csv|provas\.json|prova\.html)$/, null],
  [/^\/admin\/relatorio\/[a-z-]+\.(?:json|csv|html)$/, null],
  [/^\/admin\/recurso-fase$/, null], [/^\/admin\/recurso-fase\/(\d+)(\/.*)?$/, 'fase'], [/^\/admin\/recurso\/(\d+)(\/.*)?$/, 'recurso'],
  [/^\/admin\/cadastros\.(?:json|csv)$/, null], [/^\/admin\/titulo\/(\d+)(\/.*)?$/, 'titulo'],
  [/^\/admin\/form-pergunta\/(\d+)$/, 'pergunta'], [/^\/admin\/etapa\/(\d+)(\/.*)?$/, 'etapa'], [/^\/admin\/arquivo\/(\d+)$/, 'arquivo'],
  [/^\/admin\/documento\/(\d+)$/, 'documento'], [/^\/admin\/escola\/(\d+)(\/.*)?$/, 'escola'], [/^\/admin\/sala\/(\d+)$/, 'sala'],
  [/^\/admin\/(?:alocar|desalocar)$/, null],
  [/^\/admin\/questoes\.json$/, null], [/^\/admin\/questao$/, null], [/^\/admin\/questao\/(\d+)(\/.*)?$/, 'questao'],
  [/^\/admin\/prova$/, null], [/^\/admin\/prova\/(\d+)(\/.*)?$/, 'prova'],
  [/^\/admin\/redacao\/bancas\.json$/, null], [/^\/admin\/redacao\/banca$/, null], [/^\/admin\/redacao\/banca\/(\d+)(\/.*)?$/, 'banca'],
  [/^\/admin\/redacao\/texto\/(\d+)(\/.*)?$/, 'texto'], [/^\/admin\/redacao\/correcao\/(\d+)(\/.*)?$/, 'correcao'],
  [/^\/admin\/professores\.json$/, null], [/^\/admin\/professor$/, null], [/^\/admin\/professor\/(\d+)$/, 'professor'],
  [/^\/admin\/professores\/(?:novas-senhas|senha-inicial|importar)$/, null],
  [/^\/admin\/vista\/conjuntos$/, null], [/^\/admin\/vista\/conjunto$/, null], [/^\/admin\/vista\/conjunto\/(\d+)(\/.*)?$/, 'vista'],
];
// Rotas que listam por concurso: para usuário de empresa o concurso é obrigatório (senão listaria tudo).
const PEDE_CONCURSO = /^\/admin\/(?:recurso-fases\.json|recursos\.json|recursos\/anexos\.zip|provas\.json|prova\.html|relatorio\/.*)$/;
async function escopoEmpresa(req, u) {
  const p = req.path, E = u.empresa_id, b = req.body || {}, q = req.query || {};
  const rota = ROTAS_EMPRESA.find(([re]) => re.test(p));
  if (!rota) return false;
  const [re, tipo] = rota;
  if (tipo) { const m = p.match(re); if (!(await ehDaEmpresa(tipo, m[1], E))) return false; }
  // empresa: só edita a própria, não cria nem exclui
  if (p === '/admin/empresa' && Number(b.id) !== Number(E)) return false;
  if (/^\/admin\/empresa\//.test(p) && req.method === 'DELETE') return false;
  // listas por empresa: força a empresa do usuário
  if ('empresa' in q || /^\/admin\/(?:concursos\.json|cadastros\.(?:json|csv)|questoes\.json|redacao\/bancas\.json|professores\.json)$/.test(p)) q.empresa = String(E);
  if (PEDE_CONCURSO.test(p) && !q.concurso) return false;
  // referências por query
  if (q.concurso && !(await ehDaEmpresa('concurso', q.concurso, E))) return false;
  if (q.sala && /^\d+$/.test(String(q.sala)) && !(await ehDaEmpresa('sala', q.sala, E))) return false;
  if (q.fase && !(await ehDaEmpresa('fase', q.fase, E))) return false;
  if (q.ids && !(await ehDaEmpresa('questao', String(q.ids).split(','), E))) return false;
  // referências no corpo
  if (req.method !== 'GET') {
    if ('empresa_id' in b || /^\/admin\/(?:concurso|questao|redacao\/banca|professor|professores\/(?:senha-inicial|importar))$/.test(p)) b.empresa_id = E;
    if (b.concurso_id && !(await ehDaEmpresa('concurso', b.concurso_id, E))) return false;
    const porRota = { '/admin/concurso': 'concurso', '/admin/recurso-fase': 'fase', '/admin/questao': 'questao', '/admin/prova': 'prova',
      '/admin/redacao/banca': 'banca', '/admin/professor': 'professor' };
    if (porRota[p] && b.id && !(await ehDaEmpresa(porRota[p], b.id, E))) return false;
    if (b.sala_id && !(await ehDaEmpresa('sala', b.sala_id, E))) return false;
    if (Array.isArray(b.sala_ids) && !(await ehDaEmpresa('sala', b.sala_ids, E))) return false;
    if (Array.isArray(b.candidato_ids) && !(await ehDaEmpresa('candidato', b.candidato_ids, E))) return false;
    if (/^\/admin\/professores\//.test(p) && Array.isArray(b.ids) && !(await ehDaEmpresa('professor', b.ids, E))) return false;
    if (b.destino_id && /^\/admin\/redacao\/banca\//.test(p) && !(await ehDaEmpresa('banca', b.destino_id, E))) return false;
    if (/^\/admin\/redacao\/correcao\//.test(p)) for (const k of ['de', 'para']) if (b[k] && !(await ehDaEmpresa('professor', b[k], E))) return false;
    if (Array.isArray(b.questao_ids) && b.questao_ids.length && !(await ehDaEmpresa('questao', b.questao_ids, E))) return false;
    if (p === '/admin/vista/conjunto' && b.ref) {
      const ref = String(b.ref).trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
      const v = await pool.query('SELECT empresa_id FROM vista_conjuntos WHERE ref=$1', [ref]).catch(() => ({ rows: [] }));
      if (v.rows.length && Number(v.rows[0].empresa_id) !== Number(E)) return false;
    }
  }
  return true;
}
// ---- Login do painel: tela própria + sessão por cookie (substitui a janelinha do navegador) ----
function lerCookie(req, nome) {
  const m = String(req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(nome + '='));
  return m ? decodeURIComponent(m.slice(nome.length + 1)) : '';
}
const ADM_COOKIE = 'slx_adm';
async function sessTabela() {
  await pool.query(`CREATE TABLE IF NOT EXISTS admin_sessoes (token TEXT PRIMARY KEY, master BOOLEAN, usuario_id INT,
    criado_em TIMESTAMPTZ DEFAULT now(), expira_em TIMESTAMPTZ)`);
}
const cacheSess = new Map();
async function adminPorCookie(req) {
  const tk = lerCookie(req, ADM_COOKIE);
  if (!tk || !pool) return null;
  const c = cacheSess.get(tk); if (c && c.ate > Date.now()) return c.usuario;
  await sessTabela(); await admTabela();
  const q = await pool.query(`SELECT s.master, u.id, u.nome, u.login, u.empresa_id, u.ativo FROM admin_sessoes s
      LEFT JOIN admin_usuarios u ON u.id=s.usuario_id WHERE s.token=$1 AND s.expira_em > now()`, [tk]);
  const r = q.rows[0]; if (!r) return null;
  let usuario = null;
  if (r.master) usuario = { master: true, nome: 'Administrador geral', empresa_id: null };
  else if (r.id && r.ativo && r.empresa_id) usuario = { master: false, id: r.id, nome: r.nome || r.login, login: r.login, empresa_id: r.empresa_id };
  if (usuario) cacheSess.set(tk, { ate: Date.now() + 60e3, usuario });
  return usuario;
}
const loginTentativas = new Map();
function paginaLogin(emp, erro, next, usuario) {
  const nome = emp ? emp.nome : 'Seletrix';
  const logo = emp && emp.tem_logo ? '/empresa/' + emp.id + '/logo' : '/logo.png';
  const e = escapeHtml;
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Entrar — Painel ${e(nome)}</title><link rel="icon" href="${e(logo)}">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
<style>
:root{--navy:#0b3a5e;--navy2:#0a2f4d;--ouro:#c8a94b;--linha:#dbe4ec;--txt:#16242f;--suave:#5b7183}
*{box-sizing:border-box;margin:0;padding:0;font-family:'Inter',-apple-system,Segoe UI,Roboto,Arial,sans-serif}
body{min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px 16px;color:var(--txt);
 background:radial-gradient(circle at 20% 10%,rgba(200,169,75,.18),transparent 40%),linear-gradient(135deg,var(--navy),var(--navy2))}
.box{width:100%;max-width:400px;background:#fff;border-radius:18px;box-shadow:0 24px 60px rgba(0,0,0,.28);overflow:hidden}
.faixa{height:5px;background:linear-gradient(90deg,var(--navy),var(--ouro))}
.in{padding:34px 32px 28px}
.marca{display:flex;align-items:center;gap:12px;margin-bottom:26px}
.marca img{width:46px;height:46px;object-fit:contain;border-radius:10px}
.marca b{display:block;font-size:1.15rem;color:var(--navy)}
.marca span{font-size:.72rem;letter-spacing:.12em;text-transform:uppercase;color:var(--suave)}
h1{font-size:1.25rem;margin-bottom:4px}
p.sub{color:var(--suave);font-size:.9rem;margin-bottom:22px}
label{display:block;font-size:.8rem;font-weight:600;color:#33454f;margin:14px 0 6px}
input{width:100%;padding:12px 14px;font-size:1rem;border:1.5px solid var(--linha);border-radius:10px;outline:none;transition:.15s}
input:focus{border-color:var(--navy);box-shadow:0 0 0 3px rgba(11,58,94,.12)}
.senha{position:relative}.senha button{position:absolute;right:8px;top:50%;transform:translateY(-50%);background:none;border:none;color:var(--suave);font-size:.8rem;font-weight:600;cursor:pointer;padding:6px}
.entrar{margin-top:22px;width:100%;padding:13px;border:none;border-radius:10px;background:var(--navy);color:#fff;font-size:1rem;font-weight:700;cursor:pointer}
.entrar:hover{background:#0d4775}
.erro{margin-top:16px;background:#fdecec;color:#a12626;border:1px solid #f3c6c6;padding:10px 12px;border-radius:10px;font-size:.88rem}
.rod{text-align:center;color:var(--suave);font-size:.78rem;margin-top:22px}
</style></head><body>
<div class="box"><div class="faixa"></div><div class="in">
<div class="marca"><img src="${e(logo)}" alt=""><div><b>${e(nome)}</b><span>Painel de Gestão</span></div></div>
<h1>Entrar no painel</h1><p class="sub">Use o usuário e a senha fornecidos para você.</p>
<form method="post" action="/admin/login" autocomplete="on">
<input type="hidden" name="next" value="${e(next || '/admin')}">
<label for="u">Usuário</label><input id="u" name="usuario" autocomplete="username" required ${usuario ? 'value="' + e(usuario) + '"' : 'autofocus'}>
<label for="s">Senha</label><div class="senha"><input id="s" name="senha" type="password" autocomplete="current-password" required>
<button type="button" onclick="var i=document.getElementById('s');i.type=i.type==='password'?'text':'password';this.textContent=i.type==='password'?'Mostrar':'Ocultar'">Mostrar</button></div>
<button class="entrar" type="submit">Entrar</button>
${erro ? '<div class="erro">' + e(erro) + '</div>' : ''}
</form>
<div class="rod">© ${new Date().getFullYear()} ${e(nome)}</div>
</div></div></body></html>`;
}
function proximoSeguro(n) { n = String(n || ''); return /^\/admin(\/|$|\?)/.test(n) && !/^\/admin\/login/.test(n) ? n : '/admin'; }
app.get('/admin/login', async (req, res) => {
  if (await adminPorCookie(req).catch(() => null)) return res.redirect(proximoSeguro(req.query.next));
  res.set('Cache-Control', 'no-store').send(paginaLogin(await empresaPorHost(req), '', proximoSeguro(req.query.next)));
});
app.post('/admin/login', express.urlencoded({ extended: false }), async (req, res) => {
  const emp = await empresaPorHost(req);
  const b = req.body || {}; const next = proximoSeguro(b.next);
  const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const agora = Date.now(), lista = (loginTentativas.get(ip) || []).filter((t) => agora - t < 15 * 60e3);
  if (lista.length >= 10) return res.status(429).send(paginaLogin(emp, 'Muitas tentativas. Aguarde 15 minutos e tente de novo.', next));
  const usuario = String(b.usuario || '').trim().toLowerCase(), senha = String(b.senha || '');
  let sess = null;
  if (process.env.ADMIN_PASSWORD && senha === process.env.ADMIN_PASSWORD) sess = { master: true, usuario_id: null };
  else if (pool && usuario && senha) {
    await admTabela();
    const q = await pool.query('SELECT id, senha_hash, empresa_id, ativo FROM admin_usuarios WHERE login=$1', [usuario]);
    const u = q.rows[0];
    if (u && u.ativo && u.empresa_id && verificaSenha(senha, u.senha_hash)) {
      sess = { master: false, usuario_id: u.id };
      pool.query('UPDATE admin_usuarios SET ultimo_acesso=now() WHERE id=$1', [u.id]).catch(() => {});
    }
  }
  if (!sess) { lista.push(agora); loginTentativas.set(ip, lista); return res.status(401).send(paginaLogin(emp, 'Usuário ou senha incorretos.', next, usuario)); }
  loginTentativas.delete(ip);
  await sessTabela();
  const token = require('crypto').randomBytes(32).toString('hex');
  await pool.query("INSERT INTO admin_sessoes (token, master, usuario_id, expira_em) VALUES ($1,$2,$3, now() + interval '12 hours')", [token, sess.master, sess.usuario_id]);
  pool.query('DELETE FROM admin_sessoes WHERE expira_em < now()').catch(() => {});
  const https = String(req.headers['x-forwarded-proto'] || req.protocol || '').includes('https');
  res.setHeader('Set-Cookie', `${ADM_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${https ? '; Secure' : ''}`);
  res.redirect(next);
});
app.all('/admin/logout', async (req, res) => {
  const tk = lerCookie(req, ADM_COOKIE);
  if (tk && pool) { cacheSess.delete(tk); await pool.query('DELETE FROM admin_sessoes WHERE token=$1', [tk]).catch(() => {}); }
  res.setHeader('Set-Cookie', `${ADM_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.redirect('/admin/login');
});

async function exigirSenha(req, res, next) {
  try {
    if (!process.env.ADMIN_PASSWORD) return res.status(503).send('Defina ADMIN_PASSWORD.');
    const u = await identificarAdmin(req);
    if (!u) {
      const querPagina = req.method === 'GET' && (req.path === '/admin' || /text\/html/.test(String(req.headers.accept || '')));
      if (querPagina) return res.redirect('/admin/login?next=' + encodeURIComponent(req.originalUrl));
      return res.status(401).json({ erro: 'Sua sessão expirou. Entre de novo no painel.', login: true });
    }
    req.admin = u;
    if (!u.master && !(await escopoEmpresa(req, u)))
      return res.status(403).json({ erro: 'Seu acesso é só da sua empresa. Este item pertence a outra empresa ou é exclusivo do administrador geral.' });
    return next();
  } catch (e) { console.error('exigirSenha', e); return res.status(500).send('Erro ao verificar acesso.'); }
}
function exigirMaster(req, res, next) {
  return exigirSenha(req, res, () => (req.admin && req.admin.master) ? next() : res.status(403).json({ erro: 'Só o administrador geral pode fazer isso.' }));
}
// Quem está logado (o painel usa para travar a empresa)
app.get('/admin/eu.json', exigirSenha, (req, res) => res.json({ master: req.admin.master, nome: req.admin.nome, empresa_id: req.admin.empresa_id }));
// Usuários de acesso por empresa (só o administrador geral)
app.get('/admin/usuarios.json', exigirMaster, async (req, res) => {
  await admTabela();
  const { rows } = await pool.query(`SELECT u.id, u.login, u.nome, u.empresa_id, e.nome AS empresa, u.ativo,
      to_char(u.ultimo_acesso AT TIME ZONE 'America/Sao_Paulo','DD/MM/YYYY HH24:MI') AS ultimo_acesso
    FROM admin_usuarios u LEFT JOIN empresas e ON e.id=u.empresa_id ORDER BY e.nome, u.nome`);
  res.json({ usuarios: rows });
});
app.post('/admin/usuario', exigirMaster, async (req, res) => {
  await admTabela();
  const b = req.body || {};
  const login = String(b.login || '').trim().toLowerCase(), nome = String(b.nome || '').trim().slice(0, 120);
  const emp = parseInt(b.empresa_id) || 0, senha = String(b.senha || ''), id = parseInt(b.id) || 0;
  if (!/^[a-z0-9._@-]{3,80}$/.test(login)) return res.status(400).json({ erro: 'Usuário inválido: use letras, números, ponto, hífen ou e-mail (mín. 3).' });
  if (!emp) return res.status(400).json({ erro: 'Escolha a empresa.' });
  if (!id && senha.length < 8) return res.status(400).json({ erro: 'Crie uma senha com pelo menos 8 caracteres.' });
  if (senha && senha.length < 8) return res.status(400).json({ erro: 'A senha precisa ter pelo menos 8 caracteres.' });
  if (senha && senha === process.env.ADMIN_PASSWORD) return res.status(400).json({ erro: 'Use uma senha diferente da senha geral.' });
  const ja = await pool.query('SELECT id FROM admin_usuarios WHERE login=$1 AND id<>$2', [login, id]);
  if (ja.rows.length) return res.status(409).json({ erro: 'Já existe um usuário com esse nome de login.' });
  if (id) {
    await pool.query('UPDATE admin_usuarios SET login=$2, nome=$3, empresa_id=$4, ativo=$5' + (senha ? ', senha_hash=$6' : '') + ' WHERE id=$1',
      [id, login, nome, emp, b.ativo !== false].concat(senha ? [hashSenha(senha)] : []));
  } else {
    await pool.query('INSERT INTO admin_usuarios (login,nome,senha_hash,empresa_id,ativo) VALUES ($1,$2,$3,$4,TRUE)', [login, nome, hashSenha(senha), emp]);
  }
  cacheAdmin.clear(); cacheSess.clear();
  res.json({ ok: true });
});
app.delete('/admin/usuario/:id', exigirMaster, async (req, res) => {
  await admTabela();
  await pool.query('DELETE FROM admin_usuarios WHERE id=$1', [parseInt(req.params.id)]);
  await sessTabela(); await pool.query('DELETE FROM admin_sessoes WHERE usuario_id=$1', [parseInt(req.params.id)]);
  cacheAdmin.clear(); cacheSess.clear();
  res.json({ ok: true });
});

// ---- Empresas (multiempresa) -------------------------------
app.get('/admin/empresas.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ empresas: [] });
  const { rows } = await pool.query(`SELECT e.id, e.slug, e.nome, e.subtitulo, e.ativa, e.dominio, (e.logo_dados IS NOT NULL) AS tem_logo,
    (SELECT COUNT(*)::int FROM concursos c WHERE c.empresa_id=e.id) AS concursos FROM empresas e
    ${req.admin && !req.admin.master ? 'WHERE e.id=' + Number(req.admin.empresa_id) : ''} ORDER BY e.id`);
  res.json({ empresas: rows });
});
app.post('/admin/empresa', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const b = req.body || {};
  const nome = String(b.nome || '').trim().slice(0, 120);
  const sub = String(b.subtitulo || '').trim().slice(0, 160);
  const dom = String(b.dominio || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').slice(0, 160);
  if (!nome) return res.status(400).json({ erro: 'Informe o nome da empresa.' });
  let base = slugify(nome), slug = base, n = 2;
  while (true) { const q = await pool.query('SELECT id FROM empresas WHERE slug=$1 AND id<>$2', [slug, b.id || 0]); if (!q.rows.length) break; slug = base + '-' + (n++); }
  if (b.id) { await pool.query('UPDATE empresas SET nome=$1, subtitulo=$2, slug=$3, ativa=$4, dominio=$5 WHERE id=$6', [nome, sub, slug, b.ativa !== false, dom || null, b.id]); return res.json({ ok: true, id: b.id, slug }); }
  const r = await pool.query('INSERT INTO empresas (slug,nome,subtitulo,dominio) VALUES ($1,$2,$3,$4) RETURNING id', [slug, nome, sub, dom || null]);
  res.json({ ok: true, id: r.rows[0].id, slug });
});
app.post('/admin/empresa/:id/logo', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const buf = decodeB64((req.body || {}).dataBase64);
  if (!buf) return res.status(400).json({ erro: 'Selecione uma imagem.' });
  const mime = mimeDe(buf);
  if (mime !== 'image/png' && mime !== 'image/jpeg') return res.status(400).json({ erro: 'Envie PNG ou JPG.' });
  if (buf.length > 2 * 1024 * 1024) return res.status(400).json({ erro: 'Imagem muito grande (máx. 2 MB).' });
  await pool.query('UPDATE empresas SET logo_mime=$1, logo_dados=$2 WHERE id=$3', [mime, buf, req.params.id]);
  res.json({ ok: true });
});
app.get('/empresa/:id/logo', async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const { rows } = await pool.query('SELECT logo_mime, logo_dados FROM empresas WHERE id=$1 OR slug=$2', [parseInt(req.params.id) || 0, req.params.id]);
  if (!rows.length || !rows[0].logo_dados) return res.redirect('/logo.png');
  res.setHeader('Content-Type', rows[0].logo_mime || 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=300');
  res.send(rows[0].logo_dados);
});
app.delete('/admin/empresa/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const q = await pool.query('SELECT COUNT(*)::int n FROM concursos WHERE empresa_id=$1', [req.params.id]);
  if (q.rows[0].n) return res.status(400).json({ erro: 'Esta empresa tem ' + q.rows[0].n + ' concurso(s). Exclua ou mova os concursos antes.' });
  const t = await pool.query('SELECT COUNT(*)::int n FROM empresas');
  if (t.rows[0].n <= 1) return res.status(400).json({ erro: 'É preciso manter ao menos uma empresa.' });
  await pool.query('DELETE FROM empresas WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

app.get('/admin/concursos.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ concursos: [] });
  const emp = parseInt(req.query.empresa) || 0;
  const filtro = emp ? 'WHERE c.empresa_id=$1' : '';
  const params = emp ? [emp] : [];
  const { rows } = await pool.query(`
    SELECT c.*, 
      (SELECT COUNT(*)::int FROM candidatos k WHERE k.concurso_id=c.id) AS inscritos,
      (SELECT COUNT(*)::int FROM candidatos k WHERE k.concurso_id=c.id AND k.status='pago') AS pagos
    FROM concursos c ${filtro} ORDER BY c.criado_em DESC`, params);
  res.json({ concursos: rows.map((r) => ({ ...parseConcurso(r), inscritos: r.inscritos, pagos: r.pagos,
    pagamento_gateway: r.pagamento_gateway || 'asaas', bb_client_id: r.bb_client_id || '', bb_app_key: r.bb_app_key || '',
    bb_convenio: r.bb_convenio || '', bb_carteira: r.bb_carteira || '', bb_variacao: r.bb_variacao || '',
    bb_agencia: r.bb_agencia || '', bb_conta: r.bb_conta || '', bb_beneficiario_nome: r.bb_beneficiario_nome || '',
    bb_beneficiario_doc: r.bb_beneficiario_doc || '', bb_ambiente: r.bb_ambiente || 'homologacao', bb_secret_set: !!r.bb_client_secret })) });
});

app.post('/admin/concurso/:id/pagamento', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const id = parseInt(req.params.id);
  const b = req.body || {};
  const lim = (v) => String(v == null ? '' : v).trim().slice(0, 300);
  const gateway = (b.pagamento_gateway === 'bb') ? 'bb' : 'asaas';
  const amb = (b.bb_ambiente === 'producao') ? 'producao' : 'homologacao';
  // client_secret só é atualizado se enviado (não vazio); senão mantém o atual
  const temSecret = String(b.bb_client_secret || '').trim().length > 0;
  const campos = ['pagamento_gateway=$1', 'bb_client_id=$2', 'bb_app_key=$3', 'bb_convenio=$4', 'bb_carteira=$5',
    'bb_variacao=$6', 'bb_agencia=$7', 'bb_conta=$8', 'bb_beneficiario_nome=$9', 'bb_beneficiario_doc=$10', 'bb_ambiente=$11'];
  const vals = [gateway, lim(b.bb_client_id), lim(b.bb_app_key), lim(b.bb_convenio), lim(b.bb_carteira),
    lim(b.bb_variacao), lim(b.bb_agencia), lim(b.bb_conta), lim(b.bb_beneficiario_nome), lim(b.bb_beneficiario_doc), amb];
  if (temSecret) { campos.push('bb_client_secret=$12'); vals.push(String(b.bb_client_secret).trim()); vals.push(id); }
  else vals.push(id);
  await pool.query(`UPDATE concursos SET ${campos.join(',')} WHERE id=$${vals.length}`, vals);
  res.json({ ok: true });
});

app.post('/admin/concurso', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  try {
    const b = req.body || {};
    const lim = (v) => String(v == null ? '' : v).trim().slice(0, 300);
    let cargos = (Array.isArray(b.cargos) ? b.cargos : []).map((c) => String(c).trim()).filter(Boolean).slice(0, 100);
    let tipos = (Array.isArray(b.tipos_titulos) ? b.tipos_titulos : []).map((t) => (
      (t && typeof t === 'object')
        ? { nome: String(t.nome || '').trim(), obrigatorio: !!t.obrigatorio }
        : { nome: String(t || '').trim(), obrigatorio: false }
    )).filter((t) => t.nome).slice(0, 50);
    if (!lim(b.titulo)) return res.status(400).json({ erro: 'Informe o título do concurso.' });
    if (!cargos.length) return res.status(400).json({ erro: 'Cadastre pelo menos um cargo.' });
    const bool = (v) => v === true || v === 'true' || v === 'on';
    const dnull = (v) => { v = String(v || '').trim(); return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null; };
    const dtnull = (v) => { v = String(v || '').trim(); return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v) ? v : null; };
    const dados = {
      titulo: lim(b.titulo), orgao: lim(b.orgao), periodo: lim(b.periodo), taxa: lim(b.taxa),
      prova: lim(b.prova), vagas: lim(b.vagas), pdf_url: lim(b.pdf_url),
      taxa_valor: Math.max(0, Number(String(b.taxa_valor).replace(',', '.')) || 0),
      dias_vencimento: Math.max(1, parseInt(b.dias_vencimento) || 5),
      aberto: bool(b.aberto), gratuito: bool(b.gratuito), pede_titulos: bool(b.pede_titulos), pede_laudo: bool(b.pede_laudo),
      laudo_inicio_dt: dtnull(b.laudo_inicio), laudo_fim_dt: dtnull(b.laudo_fim),
      empresa_id: parseInt(b.empresa_id) || null,
      data_inicio: dnull(b.data_inicio), data_fim: dnull(b.data_fim), data_encerramento: dnull(b.data_encerramento),
      dias_pagamento_extra: (b.dias_pagamento_extra === '' || b.dias_pagamento_extra == null ? 2 : Math.max(0, parseInt(b.dias_pagamento_extra) || 0)),
      titulos_inicio_dt: dtnull(b.titulos_inicio), titulos_fim_dt: dtnull(b.titulos_fim),
      pede_isencao: bool(b.pede_isencao), isencao_texto: String(b.isencao_texto || '').trim().slice(0, 2000),
      isencao_inicio_dt: dtnull(b.isencao_inicio), isencao_fim_dt: dtnull(b.isencao_fim),
      oculto: bool(b.oculto), pede_matricula: bool(b.pede_matricula), email_confirmacao: bool(b.email_confirmacao),
      cargos,
    };
    // slug único
    let base = slugify(dados.titulo), slug = base, n = 2;
    while (true) {
      const q = await pool.query('SELECT id FROM concursos WHERE slug=$1 AND id<>$2', [slug, b.id || 0]);
      if (!q.rows.length) break; slug = base + '-' + (n++);
    }
    if (b.id) {
      await pool.query(`UPDATE concursos SET slug=$1,titulo=$2,orgao=$3,periodo=$4,taxa=$5,prova=$6,vagas=$7,pdf_url=$8,taxa_valor=$9,dias_vencimento=$10,cargos=$11,aberto=$12,gratuito=$13,pede_titulos=$14,tipos_titulos=$15,data_inicio=$16,data_fim=$17,data_encerramento=$18,titulos_inicio_dt=$19,titulos_fim_dt=$20,pede_laudo=$21,laudo_inicio_dt=$22,laudo_fim_dt=$23,empresa_id=COALESCE($24,empresa_id),pede_isencao=$25,isencao_texto=$26,isencao_inicio_dt=$27,isencao_fim_dt=$28,oculto=$29,pede_matricula=$30,email_confirmacao=$31,dias_pagamento_extra=$32 WHERE id=$33`,
        [slug, dados.titulo, dados.orgao, dados.periodo, dados.taxa, dados.prova, dados.vagas, dados.pdf_url, dados.taxa_valor, dados.dias_vencimento, JSON.stringify(cargos), dados.aberto, dados.gratuito, dados.pede_titulos, JSON.stringify(tipos), dados.data_inicio, dados.data_fim, dados.data_encerramento, dados.titulos_inicio_dt, dados.titulos_fim_dt, dados.pede_laudo, dados.laudo_inicio_dt, dados.laudo_fim_dt, dados.empresa_id, dados.pede_isencao, dados.isencao_texto, dados.isencao_inicio_dt, dados.isencao_fim_dt, dados.oculto, dados.pede_matricula, dados.email_confirmacao, dados.dias_pagamento_extra, b.id]);
      return res.json({ ok: true, id: b.id, slug });
    } else {
      const ins = await pool.query(`INSERT INTO concursos (slug,titulo,orgao,periodo,taxa,prova,vagas,pdf_url,taxa_valor,dias_vencimento,cargos,aberto,gratuito,pede_titulos,tipos_titulos,data_inicio,data_fim,data_encerramento,titulos_inicio_dt,titulos_fim_dt,pede_laudo,laudo_inicio_dt,laudo_fim_dt,empresa_id,pede_isencao,isencao_texto,isencao_inicio_dt,isencao_fim_dt,oculto,pede_matricula,email_confirmacao,dias_pagamento_extra) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,COALESCE($24,(SELECT id FROM empresas ORDER BY id LIMIT 1)),$25,$26,$27,$28,$29,$30,$31,$32) RETURNING id`,
        [slug, dados.titulo, dados.orgao, dados.periodo, dados.taxa, dados.prova, dados.vagas, dados.pdf_url, dados.taxa_valor, dados.dias_vencimento, JSON.stringify(cargos), dados.aberto, dados.gratuito, dados.pede_titulos, JSON.stringify(tipos), dados.data_inicio, dados.data_fim, dados.data_encerramento, dados.titulos_inicio_dt, dados.titulos_fim_dt, dados.pede_laudo, dados.laudo_inicio_dt, dados.laudo_fim_dt, dados.empresa_id, dados.pede_isencao, dados.isencao_texto, dados.isencao_inicio_dt, dados.isencao_fim_dt, dados.oculto, dados.pede_matricula, dados.email_confirmacao, dados.dias_pagamento_extra]);
      return res.json({ ok: true, id: ins.rows[0].id, slug });
    }
  } catch (e) { console.error('concurso:', e.message); res.status(500).json({ erro: 'Não foi possível salvar.' }); }
});

// Upload do PDF do edital (base64) -> guarda no banco e aponta o pdf_url do concurso
app.post('/admin/concurso/:id/duplicar', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Sem banco.' });
  const origem = parseInt(req.params.id);
  try {
    const orig = await pool.query('SELECT * FROM concursos WHERE id=$1', [origem]);
    if (!orig.rows.length) return res.status(404).json({ erro: 'Concurso não encontrado.' });
    const o = orig.rows[0];

    // Copia todas as colunas de configuração automaticamente. Lendo do próprio banco,
    // qualquer campo novo criado no futuro já entra na cópia sem precisar mexer aqui.
    const cols = (await pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name='concursos' ORDER BY ordinal_position`
    )).rows.map((r) => r.column_name);

    // Nunca copiados: identidade, datas (a cópia nasce sem prazos) e o que põe no ar.
    const fora = new Set(['id', 'criado_em', 'slug', 'titulo', 'aberto', 'oculto',
      'data_inicio', 'data_fim', 'data_encerramento',
      'titulos_inicio_dt', 'titulos_fim_dt', 'laudo_inicio_dt', 'laudo_fim_dt',
      'isencao_inicio_dt', 'isencao_fim_dt']);
    const copiar = cols.filter((c) => !fora.has(c));

    // Slug novo e único: base-copia, base-copia-2, base-copia-3...
    const base = String(o.slug || 'concurso').slice(0, 80) + '-copia';
    let slug = base, n = 1;
    while ((await pool.query('SELECT 1 FROM concursos WHERE slug=$1', [slug])).rows.length) { n++; slug = base + '-' + n; }

    const titulo = String(o.titulo || 'Concurso').slice(0, 250) + ' (cópia)';
    const campos = ['slug', 'titulo', 'aberto', 'oculto', ...copiar];
    const valores = [slug, titulo, false, true, ...copiar.map((c) => o[c])];
    const ph = valores.map((_, i) => '$' + (i + 1)).join(',');
    const novo = await pool.query(
      `INSERT INTO concursos (${campos.map((c) => '"' + c + '"').join(',')}) VALUES (${ph}) RETURNING id`, valores);
    const novoId = novo.rows[0].id;

    // Brasão do órgão (a imagem não muda entre edições).
    await pool.query(`INSERT INTO brasao (concurso_id,mime,dados,tamanho)
      SELECT $1,mime,dados,tamanho FROM brasao WHERE concurso_id=$2`, [novoId, origem]);
    // Etapas do concurso e fases de recurso: vem a estrutura, sem os prazos.
    await pool.query('INSERT INTO etapas (concurso_id,nome,ordem) SELECT $1,nome,ordem FROM etapas WHERE concurso_id=$2', [novoId, origem]);
    await pool.query('INSERT INTO recurso_fases (concurso_id,nome,abertura,fechamento) SELECT $1,nome,NULL,NULL FROM recurso_fases WHERE concurso_id=$2', [novoId, origem]);
    // Formulário de inscrição: as perguntas vêm junto (é configuração), sem as respostas.
    await pool.query(`INSERT INTO form_perguntas (concurso_id,texto,tipo,opcoes,obrigatoria,ordem)
      SELECT $1,texto,tipo,opcoes,obrigatoria,ordem FROM form_perguntas WHERE concurso_id=$2`, [novoId, origem]);

    res.json({ ok: true, id: novoId, slug, titulo });
  } catch (e) {
    console.error('duplicar concurso:', e.message);
    res.status(500).json({ erro: 'Não foi possível duplicar: ' + e.message });
  }
});
app.post('/admin/concurso/:id/edital', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  try {
    const id = parseInt(req.params.id);
    const c = await lerConcursoPorChave(String(id));
    if (!c) return res.status(404).json({ erro: 'Concurso não encontrado.' });
    let b64 = String((req.body || {}).dataBase64 || '');
    const virg = b64.indexOf(',');
    if (virg > -1 && b64.slice(0, virg).includes('base64')) b64 = b64.slice(virg + 1);
    if (!b64) return res.status(400).json({ erro: 'Selecione um arquivo PDF.' });
    const buf = Buffer.from(b64, 'base64');
    if (buf.length < 4 || buf.slice(0, 4).toString('latin1') !== '%PDF')
      return res.status(400).json({ erro: 'O arquivo precisa ser um PDF válido.' });
    if (buf.length > 15 * 1024 * 1024) return res.status(400).json({ erro: 'PDF muito grande (máximo 15 MB).' });
    await pool.query(
      `INSERT INTO edital_pdf (concurso_id, filename, dados, tamanho) VALUES ($1,$2,$3,$4)
       ON CONFLICT (concurso_id) DO UPDATE SET filename=EXCLUDED.filename, dados=EXCLUDED.dados, tamanho=EXCLUDED.tamanho, criado_em=now()`,
      [id, String((req.body || {}).filename || 'edital.pdf').slice(0, 200), buf, buf.length]);
    const pdf_url = '/edital/' + c.slug + '.pdf';
    await pool.query('UPDATE concursos SET pdf_url=$1 WHERE id=$2', [pdf_url, id]);
    res.json({ ok: true, pdf_url });
  } catch (e) { console.error('upload edital:', e.message); res.status(500).json({ erro: 'Não foi possível enviar o PDF.' }); }
});

// Títulos anexados por um candidato (listar + baixar)
// Quantos inscritos têm e-mail (mostrado antes de disparar o envio em massa).
app.get('/admin/concurso/:id/email-massa/contagem', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ com_email: 0, total: 0 });
  const cid = parseInt(req.params.id);
  const t = await pool.query('SELECT COUNT(*)::int AS total FROM candidatos WHERE concurso_id=$1', [cid]);
  const e = await pool.query("SELECT COUNT(*)::int AS com FROM candidatos WHERE concurso_id=$1 AND email IS NOT NULL AND email <> ''", [cid]);
  res.json({ com_email: e.rows[0].com, total: t.rows[0].total, tem_smtp: temEmail });
});

// Envio de e-mail em massa aos inscritos de um concurso. Em LOTES com pausa,
// para não estourar o limite da Locaweb (caixas comuns não são feitas para
// disparo em massa). Cada e-mail que falha é contado, sem interromper o resto.
app.post('/admin/concurso/:id/email-massa', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  if (!temEmail) return res.status(400).json({ erro: 'E-mail não configurado no servidor (variáveis SMTP).' });
  const cid = parseInt(req.params.id);
  const b = req.body || {};
  const assunto = String(b.assunto || '').trim();
  const mensagem = String(b.mensagem || '').trim();
  if (!assunto || !mensagem) return res.status(400).json({ erro: 'Preencha o assunto e a mensagem.' });
  if (assunto.length > 200) return res.status(400).json({ erro: 'Assunto muito longo.' });

  // destinatários: inscritos do concurso que têm e-mail
  const { rows } = await pool.query(
    "SELECT nome, email, protocolo, cargo FROM candidatos WHERE concurso_id=$1 AND email IS NOT NULL AND email <> '' ORDER BY id", [cid]);
  if (!rows.length) return res.json({ ok: true, enviados: 0, falhas: 0, total: 0, aviso: 'Nenhum inscrito com e-mail neste concurso.' });

  // nome da empresa (rodapé)
  let empresaNome = '';
  try {
    const en = await pool.query('SELECT e.nome FROM concursos c LEFT JOIN empresas e ON e.id=c.empresa_id WHERE c.id=$1', [cid]);
    empresaNome = (en.rows[0] && en.rows[0].nome) || '';
  } catch (e) { /* ignora */ }
  const ct = await pool.query('SELECT titulo FROM concursos WHERE id=$1', [cid]);
  const concursoTitulo = (ct.rows[0] && ct.rows[0].titulo) || '';

  // Responde já e processa em segundo plano (200 e-mails levam minutos).
  res.json({ ok: true, iniciado: true, total: rows.length });

  const LOTE = 20;        // e-mails por lote
  const PAUSA_MS = 8000;  // pausa entre lotes (8s) — respeita o limite da Locaweb
  let enviados = 0, falhas = 0;
  (async () => {
    for (let i = 0; i < rows.length; i += LOTE) {
      const lote = rows.slice(i, i + LOTE);
      for (const c of lote) {
        const corpoHtml = `<div style="font-family:Arial,sans-serif;max-width:560px;color:#222">`
          + `<p>Olá, <b>${escapeHtml(c.nome)}</b>!</p>`
          + mensagem.split('\n').map((l) => `<p>${escapeHtml(l)}</p>`).join('')
          + `<table style="border-collapse:collapse;margin:12px 0"><tr><td style="padding:4px 10px;color:#555">Protocolo</td><td style="padding:4px 10px"><b>${escapeHtml(c.protocolo || '-')}</b></td></tr>`
          + `<tr><td style="padding:4px 10px;color:#555">Cargo</td><td style="padding:4px 10px">${escapeHtml(c.cargo || '-')}</td></tr></table>`
          + `<hr style="border:none;border-top:1px solid #eee;margin:16px 0"><div style="color:#888;font-size:12px">${escapeHtml(empresaNome || 'Seletrix Concursos')}${concursoTitulo ? ' — ' + escapeHtml(concursoTitulo) : ''}</div></div>`;
        const corpoTexto = `Ola, ${c.nome}!\n\n${mensagem}\n\nProtocolo: ${c.protocolo || '-'} | Cargo: ${c.cargo || '-'}`;
        const ok = await enviarEmail({ para: c.email, assunto, html: corpoHtml, texto: corpoTexto });
        if (ok) enviados++; else falhas++;
      }
      if (i + LOTE < rows.length) await new Promise((r) => setTimeout(r, PAUSA_MS));
    }
    console.log(`email-massa concurso ${cid}: ${enviados} enviados, ${falhas} falhas de ${rows.length}`);
  })().catch((e) => console.error('email-massa erro:', e.message));
});
// Relatório RESUMO de títulos: uma linha por candidato, com total de pontos.
app.get('/admin/concurso/:id/titulos-resumo.csv', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const cid = parseInt(req.params.id);
  const ct = await pool.query('SELECT titulo FROM concursos WHERE id=$1', [cid]);
  const titulo = (ct.rows[0] && ct.rows[0].titulo) || 'concurso';
  const { rows } = await pool.query(`
    SELECT k.nome, k.cpf, k.cargo, k.protocolo,
      COUNT(t.id)::int AS qtd,
      COUNT(*) FILTER (WHERE t.aval_status='deferido')::int AS deferidos,
      COUNT(*) FILTER (WHERE t.aval_status='indeferido')::int AS indeferidos,
      COUNT(*) FILTER (WHERE t.aval_status IS NULL)::int AS pendentes,
      COALESCE(SUM(t.aval_pontos) FILTER (WHERE t.aval_status='deferido'),0) AS pontos
    FROM candidatos k JOIN titulos t ON t.candidato_id=k.id
    WHERE k.concurso_id=$1
    GROUP BY k.id, k.nome, k.cpf, k.cargo, k.protocolo
    ORDER BY pontos DESC, k.nome`, [cid]);
  const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const num = (v) => String(Number(v) || 0).replace('.', ',');
  const cab = ['Nome', 'CPF', 'Cargo', 'Protocolo', 'Qtd. títulos', 'Deferidos', 'Indeferidos', 'Pendentes', 'Total de pontos'];
  const linhas = rows.map((r) => [r.nome, r.cpf, r.cargo, r.protocolo, r.qtd, r.deferidos, r.indeferidos, r.pendentes, num(r.pontos)].map(esc).join(';'));
  const csv = '\uFEFF' + [cab.map(esc).join(';'), ...linhas].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="titulos_resumo_' + slugify(titulo) + '.csv"');
  res.send(csv);
});
// Cadastros de candidatos (contas), com quantas inscrições cada um tem.
async function lerCadastros(empresaId, q, soDiretos, comSemEmpresa = true) {
  const params = []; const w = [];
  if (empresaId) { params.push(empresaId); w.push(`(l.empresa_id=$${params.length}${comSemEmpresa ? ' OR (l.empresa_id IS NULL AND l.cadastro_direto)' : ''} OR EXISTS (SELECT 1 FROM candidatos k2 JOIN concursos c2 ON c2.id=k2.concurso_id WHERE k2.cpf=l.cpf AND c2.empresa_id=$${params.length}))`); }
  if (soDiretos) w.push('l.cadastro_direto');
  if (q) { params.push('%' + q + '%'); params.push(soDigitos(q) || '#'); w.push(`(l.nome ILIKE $${params.length - 1} OR l.email ILIKE $${params.length - 1} OR l.cpf LIKE '%'||$${params.length}||'%')`); }
  const { rows } = await pool.query(`SELECT l.cpf, l.nome, l.email, l.telefone, to_char(l.nascimento,'DD/MM/YYYY') AS nascimento, l.sexo, l.cidade, l.uf,
      l.cadastro_direto, to_char(l.criado_em AT TIME ZONE 'America/Sao_Paulo','DD/MM/YYYY HH24:MI') AS criado,
      (SELECT count(*) FROM candidatos k WHERE k.cpf=l.cpf)::int AS inscricoes
    FROM candidato_login l ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY l.criado_em DESC NULLS LAST`, params);
  return rows;
}
app.get('/admin/cadastros.json', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const rows = await lerCadastros(parseInt(req.query.empresa) || 0, String(req.query.q || '').trim(), req.query.diretos === '1', !!(req.admin && req.admin.master));
  res.json({ total: rows.length, sem_inscricao: rows.filter((r) => !r.inscricoes).length, cadastros: rows.slice(0, 300) });
});
app.get('/admin/cadastros.csv', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const rows = await lerCadastros(parseInt(req.query.empresa) || 0, String(req.query.q || '').trim(), req.query.diretos === '1', !!(req.admin && req.admin.master));
  const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const cab = ['Nome', 'CPF', 'Nascimento', 'E-mail', 'Telefone', 'Sexo', 'Cidade', 'UF', 'Cadastro em', 'Origem', 'Inscrições'];
  const linhas = rows.map((r) => [r.nome, r.cpf, r.nascimento, r.email, r.telefone, r.sexo, r.cidade, r.uf, r.criado,
    r.cadastro_direto ? 'Cadastro na Área do Candidato' : 'Inscrição em concurso', r.inscricoes].map(esc).join(';'));
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="cadastros_candidatos.csv"');
  res.send('\uFEFF' + [cab.map(esc).join(';'), ...linhas].join('\r\n'));
});
// Relatório DETALHADO de títulos: uma linha por título, com observação.
app.get('/admin/concurso/:id/titulos-detalhe.csv', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const cid = parseInt(req.params.id);
  const ct = await pool.query('SELECT titulo FROM concursos WHERE id=$1', [cid]);
  const titulo = (ct.rows[0] && ct.rows[0].titulo) || 'concurso';
  const { rows } = await pool.query(`
    SELECT k.nome, k.cpf, k.cargo, k.protocolo,
      t.tipo, t.filename, t.aval_status, t.aval_pontos, t.aval_obs,
      to_char(t.aval_em,'DD/MM/YYYY HH24:MI') AS avaliado_em
    FROM candidatos k JOIN titulos t ON t.candidato_id=k.id
    WHERE k.concurso_id=$1
    ORDER BY k.nome, t.id`, [cid]);
  const statusTxt = (s) => s === 'deferido' ? 'DEFERIDO' : s === 'indeferido' ? 'INDEFERIDO' : 'NÃO AVALIADO';
  const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const num = (v) => v == null ? '' : String(Number(v) || 0).replace('.', ',');
  const cab = ['Nome', 'CPF', 'Cargo', 'Protocolo', 'Título', 'Arquivo', 'Situação', 'Pontos', 'Observação', 'Avaliado em'];
  const linhas = rows.map((r) => [r.nome, r.cpf, r.cargo, r.protocolo, r.tipo, r.filename,
    statusTxt(r.aval_status), num(r.aval_pontos), r.aval_obs, r.avaliado_em].map(esc).join(';'));
  const csv = '\uFEFF' + [cab.map(esc).join(';'), ...linhas].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="titulos_detalhe_' + slugify(titulo) + '.csv"');
  res.send(csv);
});
app.get('/admin/concurso/:id/titulos.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ candidatos: [] });
  const cid = parseInt(req.params.id);
  const { rows } = await pool.query(`
    SELECT k.id, k.nome, k.cpf, k.cargo, k.protocolo,
           COUNT(t.id)::int AS qtd,
           COUNT(*) FILTER (WHERE t.aval_status='deferido')::int AS deferidos,
           COUNT(*) FILTER (WHERE t.aval_status='indeferido')::int AS indeferidos,
           COUNT(*) FILTER (WHERE t.aval_status IS NULL)::int AS pendentes,
           COALESCE(SUM(t.aval_pontos) FILTER (WHERE t.aval_status='deferido'),0) AS pontos
    FROM candidatos k JOIN titulos t ON t.candidato_id=k.id
    WHERE k.concurso_id=$1
    GROUP BY k.id, k.nome, k.cpf, k.cargo, k.protocolo
    ORDER BY (COUNT(*) FILTER (WHERE t.aval_status IS NULL)) DESC, k.nome`, [cid]);
  res.json({ candidatos: rows });
});
app.get('/admin/inscrito/:id/titulos.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ titulos: [] });
  const { rows } = await pool.query('SELECT id,tipo,filename,mime,tamanho,aval_status,aval_pontos,aval_obs FROM titulos WHERE candidato_id=$1 ORDER BY id', [req.params.id]);
  // Soma dos pontos dos títulos deferidos.
  const total = rows.filter((r) => r.aval_status === 'deferido').reduce((s, r) => s + (Number(r.aval_pontos) || 0), 0);
  res.json({ titulos: rows, total_pontos: total });
});
// Avaliar um título: deferir (com pontos) ou indeferir (com motivo).
app.post('/admin/titulo/:id/avaliar', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const id = parseInt(req.params.id);
  const b = req.body || {};
  const decisao = String(b.decisao || '');
  if (!['deferir', 'indeferir', 'limpar'].includes(decisao)) return res.status(400).json({ erro: 'Decisão inválida.' });
  if (decisao === 'limpar') {
    await pool.query('UPDATE titulos SET aval_status=NULL, aval_pontos=NULL, aval_obs=NULL, aval_em=NULL WHERE id=$1', [id]);
    return res.json({ ok: true, status: null });
  }
  const obs = String(b.obs || '').trim().slice(0, 500);
  let pontos = null;
  if (decisao === 'deferir') {
    pontos = Number(String(b.pontos).replace(',', '.'));
    if (!isFinite(pontos) || pontos < 0) return res.status(400).json({ erro: 'Informe uma pontuação válida (número ≥ 0).' });
  }
  const status = decisao === 'deferir' ? 'deferido' : 'indeferido';
  await pool.query('UPDATE titulos SET aval_status=$1, aval_pontos=$2, aval_obs=$3, aval_em=now() WHERE id=$4',
    [status, decisao === 'deferir' ? pontos : null, obs, id]);
  res.json({ ok: true, status });
});
// ---- ZIP dos títulos (uma pasta por candidato) -------------
// Escritor de ZIP simples, em fluxo: um arquivo por vez sai do banco direto para o download,
// sem juntar tudo na memória (importante no Render).
const ZIP_CRC = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c; } return t; })();
function zipCrc(buf) { let c = -1; for (let i = 0; i < buf.length; i++) c = ZIP_CRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function zipNomeLimpo(s) { return String(s == null ? '' : s).replace(/[\\/:*?"<>|\x00-\x1f]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 90) || 'sem-nome'; }
function criarZip(res) {
  const zlib = require('zlib');
  const central = []; let offset = 0; const usados = new Set();
  const escrever = (b) => new Promise((ok) => { if (res.write(b)) ok(); else res.once('drain', ok); });
  return {
    async add(nome, dados) {
      let n = nome, i = 2; while (usados.has(n.toLowerCase())) { const d = nome.lastIndexOf('.'); n = d > nome.lastIndexOf('/') ? nome.slice(0, d) + ' (' + i + ')' + nome.slice(d) : nome + ' (' + i + ')'; i++; }
      usados.add(n.toLowerCase());
      const nb = Buffer.from(n, 'utf8'); const crc = zipCrc(dados);
      let comp = zlib.deflateRawSync(dados); let metodo = 8;
      if (comp.length >= dados.length) { comp = dados; metodo = 0; }
      const agora = new Date();
      const dt = ((agora.getFullYear() - 1980) << 9) | ((agora.getMonth() + 1) << 5) | agora.getDate();
      const hr = (agora.getHours() << 11) | (agora.getMinutes() << 5) | (agora.getSeconds() >> 1);
      const h = Buffer.alloc(30);
      h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(metodo, 8);
      h.writeUInt16LE(hr, 10); h.writeUInt16LE(dt, 12); h.writeUInt32LE(crc, 14); h.writeUInt32LE(comp.length, 18);
      h.writeUInt32LE(dados.length, 22); h.writeUInt16LE(nb.length, 26); h.writeUInt16LE(0, 28);
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(metodo, 10);
      c.writeUInt16LE(hr, 12); c.writeUInt16LE(dt, 14); c.writeUInt32LE(crc, 16); c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(dados.length, 24);
      c.writeUInt16LE(nb.length, 28); c.writeUInt32LE(offset, 42);
      central.push(Buffer.concat([c, nb]));
      await escrever(h); await escrever(nb); await escrever(comp);
      offset += 30 + nb.length + comp.length;
    },
    async fim() {
      const cd = Buffer.concat(central); const e = Buffer.alloc(22);
      e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(central.length, 8); e.writeUInt16LE(central.length, 10);
      e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(offset, 16);
      await escrever(cd); res.end(e);
    },
  };
}
const MIME_EXT = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
// ---- ZIP dos recursos: uma pasta por candidato com o texto do recurso e o anexo dele ----
app.get('/admin/recursos/anexos.zip', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const cid = parseInt(req.query.concurso) || 0;
  const params = [cid]; let filtro = '';
  if (req.query.fase) { params.push(parseInt(req.query.fase)); filtro += ' AND r.fase_id=$' + params.length; }
  if (req.query.status) { params.push(String(req.query.status)); filtro += ' AND r.status=$' + params.length; }
  const { rows } = await pool.query(`SELECT r.id, r.texto, r.status, r.criado_em, r.anexo_nome, r.anexo_mime, (r.anexo_dados IS NOT NULL) tem_anexo,
      k.nome, k.cpf, k.protocolo, k.cargo, f.nome AS fase_nome, r.questao
    FROM recursos r JOIN candidatos k ON k.id=r.candidato_id LEFT JOIN recurso_fases f ON f.id=r.fase_id
    WHERE r.concurso_id=$1${filtro} ORDER BY k.nome, r.id`, params);
  if (!rows.length) return res.status(404).send('Nenhum recurso encontrado.');
  const conc = await pool.query('SELECT titulo FROM concursos WHERE id=$1', [cid]);
  const nomeZip = 'recursos - ' + zipNomeLimpo((conc.rows[0] || {}).titulo || 'concurso') + '.zip';
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', dispo('attachment', nomeZip));
  const zip = criarZip(res);
  const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const lista = [['Recurso nº', 'Candidato', 'CPF', 'Protocolo', 'Cargo', 'Fase', 'Questão', 'Enviado em', 'Situação', 'Anexo', 'Texto'].map(esc).join(';')];
  for (const r of rows) {
    const pasta = zipNomeLimpo(r.nome) + (r.protocolo ? ' - ' + zipNomeLimpo(r.protocolo) : '') + '/';
    const quando = r.criado_em ? new Date(r.criado_em).toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo' }) : '';
    const txt = 'Recurso nº ' + r.id + '\r\nCandidato: ' + r.nome + '\r\nCPF: ' + (r.cpf || '') + '\r\nCargo: ' + (r.cargo || '') + '\r\nFase: ' + (r.fase_nome || '') + (r.questao ? '\r\nQuestão: ' + r.questao : '')
      + '\r\nEnviado em: ' + quando + '\r\n\r\n' + String(r.texto || '').replace(/\r?\n/g, '\r\n');
    await zip.add(pasta + 'recurso ' + r.id + ' - texto.txt', Buffer.from('\ufeff' + txt, 'utf8'));
    let nomeAnexo = '';
    if (r.tem_anexo) {
      const a = await pool.query('SELECT anexo_dados FROM recursos WHERE id=$1', [r.id]);
      const ext = MIME_EXT[r.anexo_mime] || '';
      let base = zipNomeLimpo(String(r.anexo_nome || 'anexo').normalize('NFC'));
      if (ext && !base.toLowerCase().endsWith(ext)) base += ext;
      nomeAnexo = 'recurso ' + r.id + ' - ' + base;
      await zip.add(pasta + nomeAnexo, a.rows[0].anexo_dados);
    }
    lista.push([r.id, r.nome, r.cpf, r.protocolo, r.cargo, r.fase_nome, r.questao || '', quando, r.status, nomeAnexo || '(sem anexo)', r.texto].map(esc).join(';'));
  }
  await zip.add('lista de recursos.csv', Buffer.from('\ufeff' + lista.join('\r\n'), 'utf8'));
  await zip.fim();
});
async function zipTitulos(res, where, params, nomeZip, comPlanilha) {
  const { rows } = await pool.query(`SELECT t.id, t.tipo, t.filename, t.mime, t.aval_status, t.aval_pontos, t.aval_obs,
      k.nome, k.cpf, k.cargo, k.protocolo
    FROM titulos t JOIN candidatos k ON k.id=t.candidato_id WHERE ${where} ORDER BY k.nome, t.id`, params);
  if (!rows.length) return res.status(404).send('Nenhum título encontrado.');
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="' + nomeZip.replace(/[^\w.\-]/g, '_') + '"; filename*=UTF-8\'\'' + encodeURIComponent(nomeZip));
  const zip = criarZip(res);
  const sit = (s) => s === 'deferido' ? 'DEFERIDO' : s === 'indeferido' ? 'INDEFERIDO' : 'NÃO AVALIADO';
  if (comPlanilha) {
    const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
    const linhas = [['Nome', 'CPF', 'Cargo', 'Inscrição', 'Pasta no ZIP', 'Título', 'Arquivo', 'Situação', 'Pontos', 'Observação'].map(esc).join(';')];
    rows.forEach((r) => linhas.push([r.nome, r.cpf, r.cargo, r.protocolo, zipNomeLimpo(r.nome + ' - ' + (r.protocolo || r.cpf || '')), r.tipo, r.filename,
      sit(r.aval_status), r.aval_pontos == null ? '' : String(r.aval_pontos).replace('.', ','), r.aval_obs].map(esc).join(';')));
    await zip.add('Lista de candidatos e títulos.csv', Buffer.from('﻿' + linhas.join('\r\n'), 'utf8'));
  }
  const cont = {};
  try {
    for (const r of rows) {
      const d = await pool.query('SELECT dados FROM titulos WHERE id=$1', [r.id]);
      const dados = d.rows[0] && d.rows[0].dados; if (!dados) continue;
      const pasta = zipNomeLimpo(r.nome + ' - ' + (r.protocolo || r.cpf || ''));
      cont[pasta] = (cont[pasta] || 0) + 1;
      let arq = zipNomeLimpo(r.filename || 'documento');
      if (!/\.[a-z0-9]{2,5}$/i.test(arq)) arq += MIME_EXT[r.mime] || '';
      const prefixo = String(cont[pasta]).padStart(2, '0') + ' - ' + (r.tipo ? zipNomeLimpo(r.tipo).slice(0, 50) + ' - ' : '');
      await zip.add(pasta + '/' + prefixo + arq, dados);
    }
    await zip.fim();
  } catch (e) { console.error('zip titulos', e.message); res.destroy(e); }
}
app.get('/admin/concurso/:id/titulos.zip', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const cid = parseInt(req.params.id);
  const ct = await pool.query('SELECT titulo FROM concursos WHERE id=$1', [cid]);
  const titulo = (ct.rows[0] && ct.rows[0].titulo) || 'concurso';
  await zipTitulos(res, 'k.concurso_id=$1', [cid], 'Titulos - ' + zipNomeLimpo(titulo) + '.zip', true);
});
app.get('/admin/inscrito/:id/titulos.zip', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const k = await pool.query('SELECT nome, protocolo, cpf FROM candidatos WHERE id=$1', [parseInt(req.params.id)]);
  if (!k.rows.length) return res.status(404).send('Candidato não encontrado.');
  await zipTitulos(res, 'k.id=$1', [parseInt(req.params.id)], zipNomeLimpo(k.rows[0].nome + ' - ' + (k.rows[0].protocolo || k.rows[0].cpf || '')) + '.zip', false);
});
app.get('/admin/titulo/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const { rows } = await pool.query('SELECT filename,mime,dados FROM titulos WHERE id=$1', [req.params.id]);
  if (!rows.length || !rows[0].dados) return res.status(404).send('Não encontrado.');
  res.setHeader('Content-Type', rows[0].mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', 'inline; filename="' + String(rows[0].filename || 'arquivo').replace(/[^\w.\-]/g, '_') + '"');
  res.send(rows[0].dados);
});

// Upload / remoção do brasão do órgão
app.post('/admin/concurso/:id/brasao', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const id = parseInt(req.params.id);
  const c = await lerConcursoPorChave(String(id));
  if (!c) return res.status(404).json({ erro: 'Concurso não encontrado.' });
  const buf = decodeB64((req.body || {}).dataBase64);
  if (!buf) return res.status(400).json({ erro: 'Selecione uma imagem.' });
  const mime = mimeDe(buf);
  if (mime !== 'image/jpeg' && mime !== 'image/png') return res.status(400).json({ erro: 'Envie uma imagem JPG ou PNG.' });
  if (buf.length > 2 * 1024 * 1024) return res.status(400).json({ erro: 'Imagem muito grande (máx. 2 MB).' });
  await pool.query(`INSERT INTO brasao (concurso_id,mime,dados,tamanho) VALUES ($1,$2,$3,$4)
    ON CONFLICT (concurso_id) DO UPDATE SET mime=EXCLUDED.mime, dados=EXCLUDED.dados, tamanho=EXCLUDED.tamanho, criado_em=now()`, [id, mime, buf, buf.length]);
  const url = '/brasao/' + id;
  await pool.query('UPDATE concursos SET brasao_url=$1 WHERE id=$2', [url, id]);
  res.json({ ok: true, brasao_url: url });
});
app.post('/admin/concurso/:id/brasao/remover', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const id = parseInt(req.params.id);
  await pool.query('DELETE FROM brasao WHERE concurso_id=$1', [id]);
  await pool.query('UPDATE concursos SET brasao_url=NULL WHERE id=$1', [id]);
  res.json({ ok: true });
});

app.get('/admin/inscritos.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ inscritos: [] });
  const cid = req.query.concurso;
  // Colunas de texto apenas — nunca os BYTEA (laudo/cartão/isenção), senão a lista
  // fica com megabytes por candidato e trava a tela. Flags booleanas indicam presença.
  const campos = `k.id, k.protocolo, k.nome, k.cpf, k.email, k.telefone, k.sexo, k.cargo, k.pcd,
    k.nome_social, k.cidade, k.uf, k.nascimento, k.status, k.invoice_url, k.criado_em, k.concurso_id,
    k.matricula, k.condicao_especial, k.quer_isencao, k.isencao_status, k.isencao_motivo, k.isencao_obs,
    k.pcd_status, k.pcd_obs,
    (k.laudo_dados IS NOT NULL) AS tem_laudo, (k.cartao_dados IS NOT NULL) AS tem_cartao,
    (k.isencao_doc_dados IS NOT NULL) AS tem_isencao_doc`;
  const sel = 'SELECT ' + campos + ', c.titulo AS concurso, (SELECT COUNT(*)::int FROM titulos t WHERE t.candidato_id=k.id) AS titulos FROM candidatos k LEFT JOIN concursos c ON c.id=k.concurso_id';
  const { rows } = cid
    ? await pool.query(sel + ' WHERE k.concurso_id=$1 ORDER BY k.id DESC', [cid])
    : (req.admin && !req.admin.master)
      ? await pool.query(sel + ' WHERE c.empresa_id=$1 ORDER BY k.id DESC', [req.admin.empresa_id])
      : await pool.query(sel + ' ORDER BY k.id DESC');
  res.json({ inscritos: rows });
});

// Editar dados de uma inscrição (inclui status de pagamento)
app.post('/admin/inscrito/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  try {
    const id = parseInt(req.params.id);
    const b = req.body || {};
    const nome = (b.nome || '').trim(), cpf = soDigitos(b.cpf), cargo = (b.cargo || '').trim();
    if (nome.length < 3) return res.status(400).json({ erro: 'Informe o nome completo.' });
    if (!cpfValido(cpf)) return res.status(400).json({ erro: 'CPF inválido.' });
    if (!cargo) return res.status(400).json({ erro: 'Informe o cargo.' });
    // Nascimento: aceita YYYY-MM-DD (input date). Guarda null se vazio/ inválido.
    let nasc = null;
    if (b.nascimento) { const m = String(b.nascimento).match(/^\d{4}-\d{2}-\d{2}$/); if (m) nasc = b.nascimento; }
    // CPF não pode colidir com outro inscrito do MESMO concurso.
    const dup = await pool.query('SELECT id FROM candidatos WHERE cpf=$1 AND concurso_id=(SELECT concurso_id FROM candidatos WHERE id=$2) AND id<>$2 LIMIT 1', [cpf, id]);
    if (dup.rows.length) return res.status(400).json({ erro: 'Já existe outro inscrito com este CPF neste concurso.' });
    const status = ['inscrito', 'aguardando_pagamento', 'pago', 'isento'].includes(b.status) ? b.status : null;
    await pool.query(
      `UPDATE candidatos SET nome=$1,cpf=$2,email=$3,telefone=$4,cargo=$5,cidade=$6,uf=$7,pcd=$8,sexo=$9,nome_social=$10,status=COALESCE($11,status),nascimento=COALESCE($12,nascimento),matricula=$13 WHERE id=$14`,
      [nome, cpf, (b.email || '').trim() || null, soDigitos(b.telefone) || null, cargo,
       (b.cidade || '').trim() || null, (b.uf || '').trim().toUpperCase() || null,
       b.pcd === true || b.pcd === 'true' || b.pcd === 'on', b.sexo || null,
       (b.nome_social || '').trim() || null, status, nasc, String(b.matricula || '').trim().slice(0, 60) || null, id]);
    res.json({ ok: true });
  } catch (e) { console.error('editar inscrito:', e.message); res.status(500).json({ erro: 'Não foi possível salvar.' }); }
});

// Excluir uma inscrição (remove também os títulos anexados)
// Reset de senha da Área do Candidato, pelo admin. Gera uma senha provisória
// (ou aceita uma definida por você) e a devolve UMA vez, para você repassar ao
// candidato. A senha fica com hash — ninguém consegue lê-la depois.
app.post('/admin/inscrito/:id/reset-senha', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const id = parseInt(req.params.id);
  const k = await pool.query('SELECT cpf, nome FROM candidatos WHERE id=$1', [id]);
  if (!k.rows.length) return res.status(404).json({ erro: 'Candidato não encontrado.' });
  const cpf = soDigitos(k.rows[0].cpf);
  const nome = k.rows[0].nome;
  // Senha definida pelo admin, ou uma provisória curta e fácil de ditar.
  let nova = String((req.body || {}).nova_senha || '').trim();
  if (!nova) {
    nova = 'SLX' + Math.floor(1000 + Math.random() * 9000); // ex.: SLX4821
  }
  if (nova.length < 4) return res.status(400).json({ erro: 'A senha deve ter ao menos 4 caracteres.' });
  // Upsert: cria o login se não existir, senão troca o hash.
  await pool.query(`INSERT INTO candidato_login (cpf, senha_hash, nome) VALUES ($1,$2,$3)
    ON CONFLICT (cpf) DO UPDATE SET senha_hash=EXCLUDED.senha_hash`, [cpf, hashSenha(nova), nome]);
  res.json({ ok: true, senha: nova, cpf });
});

app.delete('/admin/inscrito/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  try {
    const id = parseInt(req.params.id);
    await pool.query('DELETE FROM titulos WHERE candidato_id=$1', [id]);
    await pool.query('DELETE FROM candidatos WHERE id=$1', [id]);
    res.json({ ok: true });
  } catch (e) { console.error('excluir inscrito:', e.message); res.status(500).json({ erro: 'Não foi possível excluir.' }); }
});

app.get('/admin/inscritos.csv', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const cid = req.query.concurso;
  const { rows } = cid
    ? await pool.query('SELECT k.*, c.titulo AS concurso FROM candidatos k LEFT JOIN concursos c ON c.id=k.concurso_id WHERE k.concurso_id=$1 ORDER BY k.id', [cid])
    : (req.admin && !req.admin.master)
      ? await pool.query('SELECT k.*, c.titulo AS concurso FROM candidatos k LEFT JOIN concursos c ON c.id=k.concurso_id WHERE c.empresa_id=$1 ORDER BY k.id', [req.admin.empresa_id])
      : await pool.query('SELECT k.*, c.titulo AS concurso FROM candidatos k LEFT JOIN concursos c ON c.id=k.concurso_id ORDER BY k.id');
  const cols = ['protocolo', 'concurso', 'nome', 'cpf', 'matricula', 'nascimento', 'email', 'telefone', 'sexo', 'cargo', 'pcd', 'nome_social', 'cidade', 'uf', 'status', 'invoice_url', 'criado_em'];
  const cab = ['Protocolo', 'Concurso', 'Nome', 'CPF', 'Matrícula', 'Nascimento', 'E-mail', 'Telefone', 'Sexo', 'Cargo', 'PcD', 'Nome social', 'Cidade', 'UF', 'Status', 'Link pagamento', 'Inscrito em'];
  const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const linhas = rows.map((r) => cols.map((c) => {
    if (c === 'pcd') return esc(r[c] ? 'Sim' : 'Não');
    if (c === 'criado_em') return esc(new Date(r[c]).toLocaleString('pt-BR'));
    return esc(r[c]);
  }).join(';'));
  const csv = '\uFEFF' + [cab.join(';'), ...linhas].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="inscritos_seletrix.csv"');
  res.send(csv);
});

app.post('/admin/cobranca/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  if (!temAsaas) return res.status(400).json({ erro: 'Configure a chave do ASAAS.' });
  try {
    const { rows } = await pool.query('SELECT * FROM candidatos WHERE id=$1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ erro: 'Inscrito não encontrado.' });
    const c = rows[0];
    const concurso = await lerConcursoPorChave(String(c.concurso_id));
    if (!concurso || Number(concurso.taxa_valor) <= 0) return res.status(400).json({ erro: 'Defina o valor da taxa do concurso (mín. R$ 5,00).' });
    const pay = await criarCobranca({ id: c.id, nome: c.nome, cpf: c.cpf, email: c.email, telefone: c.telefone, cargo: c.cargo, protocolo: c.protocolo }, concurso);
    await pool.query("UPDATE candidatos SET status='aguardando_pagamento' WHERE id=$1", [c.id]);
    await persistirPagamento(c.id, pay);
    res.json({ ok: true, invoiceUrl: pay.invoiceUrl });
  } catch (e) { console.error('cobranca:', e.message); res.status(500).json({ erro: e.message }); }
});

// ---- Formulário de inscrição (admin) -----------------------
app.get('/admin/concurso/:id/form.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ perguntas: [] });
  const { rows } = await pool.query('SELECT id, texto, tipo, opcoes, obrigatoria, ordem FROM form_perguntas WHERE concurso_id=$1 ORDER BY ordem, id', [parseInt(req.params.id)]);
  res.json({ perguntas: rows.map((p) => { let o = []; try { o = JSON.parse(p.opcoes || '[]'); } catch {} return { ...p, opcoes: Array.isArray(o) ? o : [] }; }) });
});
app.post('/admin/concurso/:id/form-pergunta', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Sem banco.' });
  const b = req.body || {};
  const cid = parseInt(req.params.id);
  const texto = String(b.texto || '').trim().slice(0, 500);
  if (!texto) return res.status(400).json({ erro: 'Escreva a pergunta.' });
  const tipo = b.tipo === 'escolha' ? 'escolha' : 'texto';
  const opcoes = (Array.isArray(b.opcoes) ? b.opcoes : []).map((o) => String(o).trim().slice(0, 200)).filter(Boolean).slice(0, 30);
  if (tipo === 'escolha' && opcoes.length < 2) return res.status(400).json({ erro: 'Uma pergunta de escolha precisa de pelo menos 2 opções.' });
  const obrig = !(b.obrigatoria === false || b.obrigatoria === 'false');
  const ordem = parseInt(b.ordem) || 0;
  if (b.id) {
    await pool.query('UPDATE form_perguntas SET texto=$1,tipo=$2,opcoes=$3,obrigatoria=$4,ordem=$5 WHERE id=$6 AND concurso_id=$7',
      [texto, tipo, JSON.stringify(opcoes), obrig, ordem, parseInt(b.id), cid]);
    return res.json({ ok: true, id: parseInt(b.id) });
  }
  const prox = await pool.query('SELECT COALESCE(MAX(ordem),0)+1 AS n FROM form_perguntas WHERE concurso_id=$1', [cid]);
  const r = await pool.query('INSERT INTO form_perguntas (concurso_id,texto,tipo,opcoes,obrigatoria,ordem) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [cid, texto, tipo, JSON.stringify(opcoes), obrig, ordem || prox.rows[0].n]);
  res.json({ ok: true, id: r.rows[0].id });
});
app.delete('/admin/form-pergunta/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Sem banco.' });
  const id = parseInt(req.params.id);
  await pool.query('DELETE FROM form_respostas WHERE pergunta_id=$1', [id]);
  await pool.query('DELETE FROM form_perguntas WHERE id=$1', [id]);
  res.json({ ok: true });
});
// Relatório: uma linha por candidato, uma coluna por pergunta.
app.get('/admin/concurso/:id/formulario.csv', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const cid = parseInt(req.params.id);
  const ct = await pool.query('SELECT titulo FROM concursos WHERE id=$1', [cid]);
  const titulo = (ct.rows[0] && ct.rows[0].titulo) || 'concurso';
  const perg = (await pool.query('SELECT id, texto FROM form_perguntas WHERE concurso_id=$1 ORDER BY ordem, id', [cid])).rows;
  if (!perg.length) return res.status(400).send('Este concurso não tem formulário cadastrado.');
  const cands = (await pool.query('SELECT id, nome, cpf, cargo, protocolo FROM candidatos WHERE concurso_id=$1 ORDER BY nome', [cid])).rows;
  const resp = (await pool.query(`SELECT r.candidato_id, r.pergunta_id, r.resposta FROM form_respostas r
    JOIN candidatos k ON k.id=r.candidato_id WHERE k.concurso_id=$1`, [cid])).rows;
  const mapa = {};
  resp.forEach((r) => { (mapa[r.candidato_id] = mapa[r.candidato_id] || {})[r.pergunta_id] = r.resposta; });
  const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const cab = ['Nome', 'CPF', 'Cargo', 'Protocolo', ...perg.map((p) => p.texto)];
  const linhas = cands.map((k) => [k.nome, k.cpf, k.cargo, k.protocolo,
    ...perg.map((p) => (mapa[k.id] || {})[p.id] || '')].map(esc).join(';'));
  const csv = '\uFEFF' + [cab.map(esc).join(';'), ...linhas].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="formulario_' + slugify(titulo) + '.csv"');
  res.send(csv);
});

// ---- Etapas / Documentos (admin) ---------------------------
app.get('/admin/concurso/:id/etapas.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ etapas: [], documentos: [] });
  const cid = parseInt(req.params.id);
  const et = await pool.query('SELECT id,nome,ordem FROM etapas WHERE concurso_id=$1 ORDER BY ordem,id', [cid]);
  const ar = await pool.query('SELECT ea.id,ea.etapa_id,ea.filename,ea.mime,ea.tamanho FROM etapa_arquivos ea JOIN etapas e ON e.id=ea.etapa_id WHERE e.concurso_id=$1 ORDER BY ea.id', [cid]);
  const dc = await pool.query('SELECT id,titulo,filename,mime,tamanho FROM documentos WHERE concurso_id=$1 ORDER BY id DESC', [cid]);
  const etapas = et.rows.map((e) => ({ id: e.id, nome: e.nome, arquivos: ar.rows.filter((a) => a.etapa_id === e.id) }));
  res.json({ etapas, documentos: dc.rows });
});
app.post('/admin/concurso/:id/etapa', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const cid = parseInt(req.params.id);
  const nome = String((req.body || {}).nome || '').trim().slice(0, 120);
  if (!nome) return res.status(400).json({ erro: 'Informe o nome da etapa.' });
  const o = await pool.query('SELECT COALESCE(MAX(ordem),0)+1 AS n FROM etapas WHERE concurso_id=$1', [cid]);
  const r = await pool.query('INSERT INTO etapas (concurso_id,nome,ordem) VALUES ($1,$2,$3) RETURNING id', [cid, nome, o.rows[0].n]);
  res.json({ ok: true, id: r.rows[0].id });
});
app.post('/admin/etapa/:id/rename', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const nome = String((req.body || {}).nome || '').trim().slice(0, 120);
  if (!nome) return res.status(400).json({ erro: 'Informe o nome.' });
  await pool.query('UPDATE etapas SET nome=$1 WHERE id=$2', [nome, req.params.id]);
  res.json({ ok: true });
});
app.delete('/admin/etapa/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const id = parseInt(req.params.id);
  await pool.query('DELETE FROM etapa_arquivos WHERE etapa_id=$1', [id]);
  await pool.query('DELETE FROM etapas WHERE id=$1', [id]);
  res.json({ ok: true });
});
app.post('/admin/etapa/:id/arquivo', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const buf = decodeB64((req.body || {}).dataBase64);
  if (!buf) return res.status(400).json({ erro: 'Selecione um arquivo.' });
  const mime = mimeDe(buf);
  if (!mime) return res.status(400).json({ erro: 'Formato inválido. Envie PDF, JPG ou PNG.' });
  if (buf.length > 10 * 1024 * 1024) return res.status(400).json({ erro: 'Arquivo muito grande (máx. 10 MB).' });
  await pool.query('INSERT INTO etapa_arquivos (etapa_id,filename,mime,dados,tamanho) VALUES ($1,$2,$3,$4,$5)',
    [parseInt(req.params.id), String((req.body || {}).filename || 'arquivo').slice(0, 200), mime, buf, buf.length]);
  res.json({ ok: true });
});
app.delete('/admin/arquivo/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  await pool.query('DELETE FROM etapa_arquivos WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});
app.post('/admin/concurso/:id/documento', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const buf = decodeB64((req.body || {}).dataBase64);
  if (!buf) return res.status(400).json({ erro: 'Selecione um arquivo.' });
  const mime = mimeDe(buf);
  if (!mime) return res.status(400).json({ erro: 'Formato inválido. Envie PDF, JPG ou PNG.' });
  if (buf.length > 10 * 1024 * 1024) return res.status(400).json({ erro: 'Arquivo muito grande (máx. 10 MB).' });
  await pool.query('INSERT INTO documentos (concurso_id,titulo,filename,mime,dados,tamanho) VALUES ($1,$2,$3,$4,$5,$6)',
    [parseInt(req.params.id), String((req.body || {}).titulo || '').slice(0, 160), String((req.body || {}).filename || 'arquivo').slice(0, 200), mime, buf, buf.length]);
  res.json({ ok: true });
});
app.delete('/admin/documento/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  await pool.query('DELETE FROM documentos WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ---- Relatórios (admin) ------------------------------------
function filtrosInscritos(q) {
  const where = ['k.concurso_id=$1']; const params = [parseInt(q.concurso)];
  if (q.cargo) { params.push(q.cargo); where.push('k.cargo=$' + params.length); }
  if (q.pagamento === 'pagos') where.push("k.status='pago'");
  else if (q.pagamento === 'naopagos') where.push("k.status<>'pago'");
  if (q.pcd === 'sim') where.push('k.pcd=TRUE');
  else if (q.pcd === 'nao') where.push('k.pcd=FALSE');
  return { where: where.join(' AND '), params };
}
function mascaraCpf(cpf) { cpf = soDigitos(cpf); if (cpf.length !== 11) return cpf || ''; return '***.' + cpf.slice(3, 6) + '.' + cpf.slice(6, 9) + '-**'; }
function situacaoTxt(r, gratuito) {
  if (r.isencao_status === 'pendente' || r.status === 'isencao_pendente') return 'Isenção em análise';
  if (r.isencao_status === 'aprovada' || r.status === 'isento') return 'Isento (confirmada)';
  return (r.status === 'pago' || gratuito) ? 'Confirmada' : 'Aguardando pagamento';
}
function resumoFiltros(q) {
  const p = [];
  if (q.cargo) p.push('Cargo: ' + q.cargo);
  p.push('Pagamento: ' + (q.pagamento === 'pagos' ? 'somente pagos' : q.pagamento === 'naopagos' ? 'somente não pagos' : 'todos'));
  if (q.pcd === 'sim') p.push('somente PcD'); else if (q.pcd === 'nao') p.push('exceto PcD');
  return p.join(' · ');
}

app.get('/admin/concurso/:id/isencoes.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ isencoes: [] });
  const { rows } = await pool.query(`SELECT id, nome, cpf, cargo, protocolo, isencao_status, isencao_motivo, isencao_obs,
      (isencao_doc_dados IS NOT NULL) AS tem_doc, isencao_doc_nome, to_char(isencao_analise_em,'DD/MM/YYYY HH24:MI') AS analise_em
    FROM candidatos WHERE concurso_id=$1 AND quer_isencao=TRUE ORDER BY
      CASE COALESCE(isencao_status,'pendente') WHEN 'pendente' THEN 0 WHEN 'aprovada' THEN 1 ELSE 2 END, nome`, [parseInt(req.params.id)]);
  res.json({ isencoes: rows });
});
app.get('/admin/relatorio/inscritos.json', exigirSenha, async (req, res) => {
  if (!pool || !req.query.concurso) return res.json({ total: 0 });
  const f = filtrosInscritos(req.query);
  const { rows } = await pool.query('SELECT COUNT(*)::int total FROM candidatos k WHERE ' + f.where, f.params);
  res.json({ total: rows[0].total });
});

app.get('/admin/relatorio/inscritos.csv', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const concurso = await lerConcursoPorChave(String(req.query.concurso || ''));
  if (!concurso) return res.status(400).send('Concurso inválido.');
  const f = filtrosInscritos(req.query);
  const { rows } = await pool.query('SELECT * FROM candidatos k WHERE ' + f.where + ' ORDER BY nome', f.params);
  const completa = req.query.versao === 'completa';
  const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  let cab, linha;
  if (completa) {
    cab = ['Protocolo', 'Nome', 'CPF', 'Nascimento', 'E-mail', 'Telefone', 'Sexo', 'Cargo', 'PcD', 'Nome social', 'Cidade', 'UF', 'Situação'];
    linha = (r) => [r.protocolo, r.nome, r.cpf, r.nascimento, r.email, r.telefone, r.sexo, r.cargo, (r.pcd ? 'Sim' : 'Não'), r.nome_social, r.cidade, r.uf, situacaoTxt(r, concurso.gratuito)];
  } else {
    cab = ['Nome', 'Inscrição', 'CPF', 'Cargo', 'Situação'];
    linha = (r) => [r.nome, r.protocolo, mascaraCpf(r.cpf), r.cargo, situacaoTxt(r, concurso.gratuito)];
  }
  const csv = '\uFEFF' + [cab.join(';'), ...rows.map((r) => linha(r).map(esc).join(';'))].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="lista_inscritos.csv"');
  res.send(csv);
});

app.get('/admin/relatorio/inscritos.html', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const concurso = await lerConcursoPorChave(String(req.query.concurso || ''));
  if (!concurso) return res.status(400).send('Concurso inválido.');
  const f = filtrosInscritos(req.query);
  const { rows } = await pool.query('SELECT * FROM candidatos k WHERE ' + f.where + ' ORDER BY nome', f.params);
  const completa = req.query.versao === 'completa';
  const e = escapeHtml;
  const brasao = '';
  const agora = new Date(Date.now() - 3 * 3600 * 1000).toLocaleString('pt-BR');
  let thead, tbody;
  if (completa) {
    thead = '<th>#</th><th>Nome</th><th>CPF</th><th>Nasc.</th><th>Cargo</th><th>PcD</th><th>Cidade/UF</th><th>Protocolo</th><th>Situação</th>';
    tbody = rows.map((r, i) => `<tr><td>${i + 1}</td><td>${e(r.nome)}</td><td>${e(r.cpf)}</td><td>${e(r.nascimento || '')}</td><td>${e(r.cargo)}</td><td>${r.pcd ? 'Sim' : 'Não'}</td><td>${e((r.cidade || '') + (r.uf ? '/' + r.uf : ''))}</td><td>${e(r.protocolo)}</td><td>${e(situacaoTxt(r, concurso.gratuito))}</td></tr>`).join('');
  } else {
    thead = '<th>#</th><th>Nome</th><th>CPF</th><th>Cargo</th><th>Inscrição</th><th>Situação</th>';
    tbody = rows.map((r, i) => `<tr><td>${i + 1}</td><td>${e(r.nome)}</td><td>${e(mascaraCpf(r.cpf))}</td><td>${e(r.cargo)}</td><td>${e(r.protocolo)}</td><td>${e(situacaoTxt(r, concurso.gratuito))}</td></tr>`).join('');
  }
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Lista de Inscritos</title>
<style>
 *{box-sizing:border-box;margin:0;padding:0;font-family:Arial,Helvetica,sans-serif}
 body{color:#16242f;padding:28px;font-size:13px}
 .barra-print{background:#0b3a5e;color:#fff;padding:12px 18px;border-radius:8px;display:flex;justify-content:space-between;align-items:center;margin-bottom:20px}
 .barra-print button{background:#fff;color:#0b3a5e;border:none;padding:9px 16px;border-radius:7px;font-weight:700;cursor:pointer;font-size:14px}
 .cab{display:flex;align-items:center;gap:16px;border-bottom:3px solid #0b3a5e;padding-bottom:14px;margin-bottom:6px}
 .cab .org{font-size:12px;color:#5b7183;text-transform:uppercase;letter-spacing:.05em;font-weight:700}
 .cab h1{font-size:18px;color:#0b3a5e;margin-top:2px}
 .cab h2{font-size:14px;color:#16242f;font-weight:600;margin-top:2px}
 .meta{color:#5b7183;font-size:12px;margin:10px 0 16px}
 table{width:100%;border-collapse:collapse;font-size:12px}
 th,td{border:1px solid #cdd8df;padding:6px 8px;text-align:left}
 th{background:#eef3f6;color:#0b3a5e}
 tr:nth-child(even) td{background:#f7fafc}
 .rodape{margin-top:16px;color:#5b7183;font-size:11px;display:flex;justify-content:space-between}
 @media print{.barra-print{display:none}body{padding:0}}
</style></head><body>
<div class="barra-print"><span>Confira e use <b>Imprimir → Salvar como PDF</b>.</span><button onclick="window.print()">🖨️ Imprimir / Salvar PDF</button></div>
<div class="cab">${brasao}<div><div class="org">${e(concurso.orgao || 'Processo Seletivo')}</div><h1>${e(concurso.titulo || '')}</h1><h2>Lista de Inscritos${completa ? ' (uso interno)' : ''}</h2></div></div>
<div class="meta">Filtros: ${e(resumoFiltros(req.query) || 'todos')} &nbsp;·&nbsp; Total: <b>${rows.length}</b> inscritos &nbsp;·&nbsp; Emitido em ${e(agora)}</div>
<table><thead><tr>${thead}</tr></thead><tbody>${tbody || '<tr><td colspan="9" style="text-align:center;padding:16px">Nenhum inscrito com esses filtros.</td></tr>'}</tbody></table>
<div class="rodape"><span>${e(concurso.titulo || '')} — Lista de Inscritos</span><span>Gerado pelo Seletrix</span></div>
</body></html>`;
  res.send(html);
});

// ---- Locação: escolas e salas (admin) ----------------------
app.get('/admin/concurso/:id/escolas.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ escolas: [], inscritos: 0, capacidade_total: 0, ocupados_total: 0, salas_total: 0 });
  const cid = parseInt(req.params.id);
  const es = await pool.query('SELECT id,nome,endereco FROM escolas WHERE concurso_id=$1 ORDER BY id', [cid]);
  const sl = await pool.query(`SELECT s.id,s.escola_id,s.nome,s.capacidade,s.obs,
    (SELECT COUNT(*)::int FROM candidatos k WHERE k.sala_id=s.id) AS ocupacao
    FROM salas s JOIN escolas e ON e.id=s.escola_id WHERE e.concurso_id=$1 ORDER BY s.id`, [cid]);
  const ins = await pool.query('SELECT COUNT(*)::int n FROM candidatos WHERE concurso_id=$1', [cid]);
  let capTotal = 0, ocupTotal = 0;
  const escolas = es.rows.map((e) => {
    const salas = sl.rows.filter((s) => s.escola_id === e.id);
    const cap = salas.reduce((a, s) => a + (s.capacidade || 0), 0);
    const ocup = salas.reduce((a, s) => a + (s.ocupacao || 0), 0);
    capTotal += cap; ocupTotal += ocup;
    return { id: e.id, nome: e.nome, endereco: e.endereco, salas, capacidade: cap, ocupacao: ocup };
  });
  res.json({ escolas, inscritos: ins.rows[0].n, capacidade_total: capTotal, ocupados_total: ocupTotal, salas_total: sl.rows.length });
});
app.post('/admin/concurso/:id/escola', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const nome = String((req.body || {}).nome || '').trim().slice(0, 200);
  const endereco = String((req.body || {}).endereco || '').trim().slice(0, 400);
  if (!nome) return res.status(400).json({ erro: 'Informe o nome da escola.' });
  const r = await pool.query('INSERT INTO escolas (concurso_id,nome,endereco) VALUES ($1,$2,$3) RETURNING id', [parseInt(req.params.id), nome, endereco]);
  res.json({ ok: true, id: r.rows[0].id });
});
app.post('/admin/escola/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const nome = String((req.body || {}).nome || '').trim().slice(0, 200);
  const endereco = String((req.body || {}).endereco || '').trim().slice(0, 400);
  if (!nome) return res.status(400).json({ erro: 'Informe o nome da escola.' });
  await pool.query('UPDATE escolas SET nome=$1,endereco=$2 WHERE id=$3', [nome, endereco, req.params.id]);
  res.json({ ok: true });
});
app.delete('/admin/escola/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const id = parseInt(req.params.id);
  await pool.query('UPDATE candidatos SET sala_id=NULL WHERE sala_id IN (SELECT id FROM salas WHERE escola_id=$1)', [id]);
  await pool.query('DELETE FROM salas WHERE escola_id=$1', [id]);
  await pool.query('DELETE FROM escolas WHERE id=$1', [id]);
  res.json({ ok: true });
});
app.post('/admin/escola/:id/sala', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const nome = String((req.body || {}).nome || '').trim().slice(0, 120);
  const cap = Math.max(0, parseInt((req.body || {}).capacidade) || 0);
  const obs = String((req.body || {}).obs || '').trim().slice(0, 200);
  if (!nome) return res.status(400).json({ erro: 'Informe o nome/número da sala.' });
  if (cap <= 0) return res.status(400).json({ erro: 'Informe a capacidade da sala.' });
  await pool.query('INSERT INTO salas (escola_id,nome,capacidade,obs) VALUES ($1,$2,$3,$4)', [parseInt(req.params.id), nome, cap, obs]);
  res.json({ ok: true });
});
app.post('/admin/sala/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const nome = String((req.body || {}).nome || '').trim().slice(0, 120);
  const cap = Math.max(0, parseInt((req.body || {}).capacidade) || 0);
  const obs = String((req.body || {}).obs || '').trim().slice(0, 200);
  if (!nome || cap <= 0) return res.status(400).json({ erro: 'Nome e capacidade são obrigatórios.' });
  const oc = await pool.query('SELECT COUNT(*)::int n FROM candidatos WHERE sala_id=$1', [parseInt(req.params.id)]);
  if (cap < oc.rows[0].n) return res.status(400).json({ erro: 'Esta sala já tem ' + oc.rows[0].n + ' candidato(s) alocado(s). A capacidade não pode ficar menor que ' + oc.rows[0].n + '. Remova a alocação de alguns antes, na aba Alocação.' });
  await pool.query('UPDATE salas SET nome=$1,capacidade=$2,obs=$3 WHERE id=$4', [nome, cap, obs, req.params.id]);
  res.json({ ok: true });
});
app.delete('/admin/sala/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  await pool.query('UPDATE candidatos SET sala_id=NULL WHERE sala_id=$1', [req.params.id]);
  await pool.query('DELETE FROM salas WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ---- Alocação (admin) --------------------------------------
app.get('/admin/concurso/:id/salas.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ salas: [] });
  const cid = parseInt(req.params.id);
  const { rows } = await pool.query(`SELECT s.id, s.nome, s.capacidade, e.nome AS escola,
    (SELECT COUNT(*)::int FROM candidatos k WHERE k.sala_id=s.id) AS ocupacao
    FROM salas s JOIN escolas e ON e.id=s.escola_id WHERE e.concurso_id=$1 ORDER BY e.id, s.id`, [cid]);
  res.json({ salas: rows });
});
app.get('/admin/concurso/:id/candidatos.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ candidatos: [] });
  const cid = parseInt(req.params.id); const q = req.query;
  const where = ['k.concurso_id=$1']; const params = [cid];
  if (q.cargo) { params.push(q.cargo); where.push('k.cargo=$' + params.length); }
  if (q.pagamento === 'pagos') where.push("k.status='pago'"); else if (q.pagamento === 'naopagos') where.push("k.status<>'pago'");
  if (q.pcd === 'sim') where.push('k.pcd=TRUE'); else if (q.pcd === 'nao') where.push('k.pcd=FALSE');
  if (q.aloc === 'nao') where.push('k.sala_id IS NULL'); else if (q.aloc === 'sim') where.push('k.sala_id IS NOT NULL');
  if (q.busca) { params.push('%' + String(q.busca).trim() + '%'); where.push("(k.nome ILIKE $" + params.length + " OR COALESCE(NULLIF(k.inscricao_ext,''), k.protocolo, '') ILIKE $" + params.length + ')'); }
  const { rows } = await pool.query(`SELECT k.id,k.nome,k.cpf,k.cargo,k.pcd,k.status,k.sala_id, s.nome AS sala_nome, e.nome AS escola_nome,
    COALESCE(NULLIF(k.inscricao_ext,''), k.protocolo, '') AS inscricao
    FROM candidatos k LEFT JOIN salas s ON s.id=k.sala_id LEFT JOIN escolas e ON e.id=s.escola_id
    WHERE ${where.join(' AND ')} ORDER BY k.nome LIMIT 2000`, params);
  res.json({ candidatos: rows });
});
app.post('/admin/alocar', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const b = req.body || {}; const salaId = parseInt(b.sala_id);
  const ids = (Array.isArray(b.candidato_ids) ? b.candidato_ids : []).map((x) => parseInt(x)).filter(Boolean);
  if (!salaId || !ids.length) return res.status(400).json({ erro: 'Selecione a sala e ao menos um candidato.' });
  const sala = await pool.query('SELECT s.capacidade, e.concurso_id FROM salas s JOIN escolas e ON e.id=s.escola_id WHERE s.id=$1', [salaId]);
  if (!sala.rows.length) return res.status(404).json({ erro: 'Sala não encontrada.' });
  const cap = sala.rows[0].capacidade, concursoId = sala.rows[0].concurso_id;
  const atual = await pool.query('SELECT COUNT(*)::int n FROM candidatos WHERE sala_id=$1', [salaId]);
  const entrando = await pool.query('SELECT COUNT(*)::int n FROM candidatos WHERE id = ANY($1::int[]) AND concurso_id=$2 AND (sala_id IS NULL OR sala_id <> $3)', [ids, concursoId, salaId]);
  if (atual.rows[0].n + entrando.rows[0].n > cap) {
    const livres = Math.max(0, cap - atual.rows[0].n);
    return res.status(400).json({ erro: 'Esta sala tem ' + cap + ' lugares e ' + livres + ' livre(s). Você selecionou ' + entrando.rows[0].n + ' novo(s) candidato(s).' });
  }
  await pool.query('UPDATE candidatos SET sala_id=$1 WHERE id = ANY($2::int[]) AND concurso_id=$3', [salaId, ids, concursoId]);
  res.json({ ok: true, alocados: ids.length });
});
// ---- Ensalamento geral ------------------------------------
// Distribui automaticamente os candidatos nas salas escolhidas, na ordem escolhida.
// body: { sala_ids:[...], cargos:[...] (vazio = todos), ordem:'alfabetica'|'inscricao'|'cargo',
//         separar_cargos:bool, modo:'nao_alocados'|'refazer', pagamento:'confirmados'|'todos',
//         inscricao_de, inscricao_ate, simular:bool }
const cmpNatural = (a, b) => String(a || '').localeCompare(String(b || ''), 'pt-BR', { numeric: true, sensitivity: 'base' });
async function planejarEnsalamento(cid, b) {
  const salaIds = (Array.isArray(b.sala_ids) ? b.sala_ids : []).map((x) => parseInt(x)).filter(Boolean);
  if (!salaIds.length) return { erro: 'Selecione ao menos uma sala.' };
  const cargos = (Array.isArray(b.cargos) ? b.cargos : []).map(String).filter(Boolean);
  const ordem = ['alfabetica', 'inscricao', 'cargo'].includes(b.ordem) ? b.ordem : 'alfabetica';
  const refazer = b.modo === 'refazer';
  const de = String(b.inscricao_de || '').trim(), ate = String(b.inscricao_ate || '').trim();

  // salas escolhidas, na ordem do cadastro (escola, depois sala)
  const sr = await pool.query(`SELECT s.id, s.nome, s.capacidade, e.nome AS escola, e.id AS escola_id
    FROM salas s JOIN escolas e ON e.id=s.escola_id WHERE e.concurso_id=$1 AND s.id = ANY($2::int[]) ORDER BY e.id, s.id`, [cid, salaIds]);
  if (!sr.rows.length) return { erro: 'Nenhuma das salas escolhidas pertence a este concurso.' };

  // candidatos que entram no ensalamento
  const where = ['k.concurso_id=$1']; const params = [cid];
  if (cargos.length) { params.push(cargos); where.push('k.cargo = ANY($' + params.length + '::text[])'); }
  if (b.pagamento !== 'todos') where.push("k.status IN ('pago','isento')");
  if (!refazer) where.push('k.sala_id IS NULL');
  const kr = await pool.query(`SELECT k.id, k.nome, k.cargo, k.sala_id, COALESCE(NULLIF(k.inscricao_ext,''), k.protocolo, '') AS inscricao
    FROM candidatos k WHERE ${where.join(' AND ')}`, params);
  let cands = kr.rows;
  if (de) cands = cands.filter((k) => cmpNatural(k.inscricao, de) >= 0);
  if (ate) cands = cands.filter((k) => cmpNatural(k.inscricao, ate) <= 0);
  const movidos = new Set(cands.map((k) => k.id));

  // ocupação atual das salas, sem contar quem vai ser reensalado
  const oc = await pool.query('SELECT id, sala_id, cargo FROM candidatos WHERE sala_id = ANY($1::int[])', [salaIds]);
  const salas = sr.rows.map((s) => {
    const fica = oc.rows.filter((k) => k.sala_id === s.id && !movidos.has(k.id));
    return { id: s.id, nome: s.nome, escola: s.escola, capacidade: s.capacidade,
      ocupadas: fica.length, cargos_existentes: new Set(fica.map((k) => k.cargo)), entram: [] };
  });

  // ordenação
  const porNome = (a, b2) => cmpNatural(a.nome, b2.nome);
  const porInsc = (a, b2) => cmpNatural(a.inscricao, b2.inscricao) || porNome(a, b2);
  const ordemCargo = cargos.length ? cargos : [...new Set(cands.map((k) => k.cargo))].sort(cmpNatural);
  const idxCargo = (c) => { const i = ordemCargo.indexOf(c); return i < 0 ? 999 : i; };
  const interno = ordem === 'inscricao' ? porInsc : porNome;
  const separar = !!b.separar_cargos || ordem === 'cargo';
  cands.sort((a, b2) => (separar ? idxCargo(a.cargo) - idxCargo(b2.cargo) : 0) || interno(a, b2));

  // distribuição: enche uma sala e passa para a próxima.
  // "não misturar cargos": cada cargo começa numa sala nova e não entra em sala que já tem outro cargo.
  let i = 0, semLugar = [];
  const grupos = separar ? ordemCargo.map((c) => cands.filter((k) => k.cargo === c)).filter((g) => g.length) : [cands];
  for (const g of grupos) {
    let j = 0;
    for (const s of salas) {
      if (j >= g.length) break;
      if (separar) {
        const cg = g[0].cargo;
        const outros = [...s.cargos_existentes].some((c) => c !== cg) || s.entram.some((k) => k.cargo !== cg);
        if (outros) continue;
      }
      while (j < g.length && s.ocupadas + s.entram.length < s.capacidade) s.entram.push(g[j++]);
      if (separar && s.entram.length) s.cargos_existentes.add(g[0].cargo);
    }
    semLugar = semLugar.concat(g.slice(j));
    i += g.length;
  }

  const plano = salas.map((s) => ({
    sala_id: s.id, sala: s.nome, escola: s.escola, capacidade: s.capacidade, ja_ocupadas: s.ocupadas,
    entram: s.entram.length, livres_depois: s.capacidade - s.ocupadas - s.entram.length,
    cargos: [...new Set(s.entram.map((k) => k.cargo))],
    primeiro: s.entram[0] ? { nome: s.entram[0].nome, inscricao: s.entram[0].inscricao } : null,
    ultimo: s.entram.length ? { nome: s.entram[s.entram.length - 1].nome, inscricao: s.entram[s.entram.length - 1].inscricao } : null,
    _ids: s.entram.map((k) => k.id),
  }));
  return { plano, total: cands.length, alocados: cands.length - semLugar.length, sem_lugar: semLugar.length,
    sem_lugar_exemplos: semLugar.slice(0, 5).map((k) => ({ nome: k.nome, inscricao: k.inscricao, cargo: k.cargo })) };
}
app.post('/admin/concurso/:id/ensalar', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const cid = parseInt(req.params.id); const b = req.body || {};
  let r;
  try { r = await planejarEnsalamento(cid, b); } catch (e) { console.error('ensalar', e); return res.status(500).json({ erro: 'Erro ao montar o ensalamento.' }); }
  if (r.erro) return res.status(400).json({ erro: r.erro });
  const publico = { ...r, plano: r.plano.map(({ _ids, ...p }) => p) };
  if (b.simular) return res.json({ simulacao: true, ...publico });

  const ids = [], salasDe = [];
  r.plano.forEach((p) => p._ids.forEach((id) => { ids.push(id); salasDe.push(p.sala_id); }));
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (b.modo === 'refazer') {
      // quem entrou no filtro mas ficou sem lugar também perde a sala antiga (reensalar = recomeçar)
      const todos = await planejarIdsFiltrados(client, cid, b);
      if (todos.length) await client.query('UPDATE candidatos SET sala_id=NULL WHERE id = ANY($1::int[])', [todos]);
    }
    if (ids.length) {
      await client.query(`UPDATE candidatos k SET sala_id=v.sala FROM (SELECT unnest($1::int[]) AS id, unnest($2::int[]) AS sala) v
        WHERE k.id=v.id AND k.concurso_id=$3`, [ids, salasDe, cid]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('ensalar', e);
    return res.status(500).json({ erro: 'Erro ao gravar o ensalamento. Nada foi alterado.' });
  } finally { client.release(); }
  res.json({ ok: true, ...publico });
});
async function planejarIdsFiltrados(client, cid, b) {
  const cargos = (Array.isArray(b.cargos) ? b.cargos : []).map(String).filter(Boolean);
  const where = ['k.concurso_id=$1']; const params = [cid];
  if (cargos.length) { params.push(cargos); where.push('k.cargo = ANY($' + params.length + '::text[])'); }
  if (b.pagamento !== 'todos') where.push("k.status IN ('pago','isento')");
  const kr = await client.query(`SELECT k.id, COALESCE(NULLIF(k.inscricao_ext,''), k.protocolo, '') AS inscricao FROM candidatos k WHERE ${where.join(' AND ')}`, params);
  const de = String(b.inscricao_de || '').trim(), ate = String(b.inscricao_ate || '').trim();
  return kr.rows.filter((k) => (!de || cmpNatural(k.inscricao, de) >= 0) && (!ate || cmpNatural(k.inscricao, ate) <= 0)).map((k) => k.id);
}

app.post('/admin/desalocar', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const ids = (Array.isArray((req.body || {}).candidato_ids) ? req.body.candidato_ids : []).map((x) => parseInt(x)).filter(Boolean);
  if (!ids.length) return res.status(400).json({ erro: 'Selecione ao menos um candidato.' });
  await pool.query('UPDATE candidatos SET sala_id=NULL WHERE id = ANY($1::int[])', [ids]);
  res.json({ ok: true });
});

// Locais de Prova (somente candidatos alocados)
app.get('/admin/relatorio/locais.csv', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const concurso = await lerConcursoPorChave(String(req.query.concurso || ''));
  if (!concurso) return res.status(400).send('Concurso inválido.');
  const modo = req.query.modo === 'corrido' ? 'corrido' : 'agrupado';
  const order = modo === 'corrido' ? 'k.nome' : 'e.id, s.id, k.nome';
  const { rows } = await pool.query(`SELECT k.nome,k.cpf,k.cargo,k.nascimento,k.pcd, s.nome AS sala, s.obs AS sala_obs, e.nome AS escola, e.endereco
    FROM candidatos k JOIN salas s ON s.id=k.sala_id JOIN escolas e ON e.id=s.escola_id WHERE k.concurso_id=$1 ORDER BY ${order}`, [concurso.id]);
  const completa = req.query.versao === 'completa';
  const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  let cab, linha;
  if (completa) { cab = ['Escola', 'Endereço', 'Sala', 'Nome', 'CPF', 'Nascimento', 'Cargo', 'PcD']; linha = (r) => [r.escola, r.endereco, r.sala, r.nome, r.cpf, r.nascimento, r.cargo, (r.pcd ? 'Sim' : 'Não')]; }
  else { cab = ['Escola', 'Endereço', 'Sala', 'Nome', 'CPF', 'Cargo']; linha = (r) => [r.escola, r.endereco, r.sala, r.nome, mascaraCpf(r.cpf), r.cargo]; }
  const csv = '\uFEFF' + [cab.join(';'), ...rows.map((r) => linha(r).map(esc).join(';'))].join('\r\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="locais_de_prova.csv"');
  res.send(csv);
});
app.get('/admin/relatorio/locais.html', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const concurso = await lerConcursoPorChave(String(req.query.concurso || ''));
  if (!concurso) return res.status(400).send('Concurso inválido.');
  const modo = req.query.modo === 'corrido' ? 'corrido' : 'agrupado';
  const completa = req.query.versao === 'completa';
  const order = modo === 'corrido' ? 'k.nome' : 'e.id, s.id, k.nome';
  const { rows } = await pool.query(`SELECT k.nome,k.cpf,k.cargo,k.nascimento,k.pcd, s.id AS sala_id, s.nome AS sala, s.obs AS sala_obs, e.id AS escola_id, e.nome AS escola, e.endereco
    FROM candidatos k JOIN salas s ON s.id=k.sala_id JOIN escolas e ON e.id=s.escola_id WHERE k.concurso_id=$1 ORDER BY ${order}`, [concurso.id]);
  const e = escapeHtml;
  const cpf = (c) => completa ? e(c) : e(mascaraCpf(c));
  let body = '';
  if (modo === 'agrupado') {
    const byE = {}, ordE = [];
    rows.forEach((r) => {
      if (!byE[r.escola_id]) { byE[r.escola_id] = { nome: r.escola, endereco: r.endereco, salas: {}, ordS: [] }; ordE.push(r.escola_id); }
      const E = byE[r.escola_id];
      if (!E.salas[r.sala_id]) { E.salas[r.sala_id] = { nome: r.sala, obs: r.sala_obs, cands: [] }; E.ordS.push(r.sala_id); }
      E.salas[r.sala_id].cands.push(r);
    });
    ordE.forEach((eid) => {
      const E = byE[eid];
      body += `<div class="escola"><h3>${e(E.nome)}</h3><div class="end">${e(E.endereco || '')}</div>`;
      E.ordS.forEach((sid) => {
        const S = E.salas[sid];
        body += `<div class="sala">${e(S.nome)}${S.obs ? (' — ' + e(S.obs)) : ''} <span class="qtd">(${S.cands.length} candidato(s))</span></div>`;
        body += `<table><thead><tr><th>#</th><th>Nome</th><th>CPF</th><th>Cargo</th></tr></thead><tbody>`;
        S.cands.forEach((r, i) => { body += `<tr><td>${i + 1}</td><td>${e(r.nome)}</td><td>${cpf(r.cpf)}</td><td>${e(r.cargo)}</td></tr>`; });
        body += `</tbody></table>`;
      });
      body += `</div>`;
    });
  } else {
    body = `<table><thead><tr><th>#</th><th>Nome</th><th>CPF</th><th>Cargo</th><th>Escola</th><th>Sala</th><th>Endereço</th></tr></thead><tbody>`;
    rows.forEach((r, i) => { body += `<tr><td>${i + 1}</td><td>${e(r.nome)}</td><td>${cpf(r.cpf)}</td><td>${e(r.cargo)}</td><td>${e(r.escola)}</td><td>${e(r.sala)}</td><td>${e(r.endereco || '')}</td></tr>`; });
    body += `</tbody></table>`;
  }
  const brasao = '';
  const agora = new Date(Date.now() - 3 * 3600 * 1000).toLocaleString('pt-BR');
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Locais de Prova</title>
<style>
 *{box-sizing:border-box;margin:0;padding:0;font-family:Arial,Helvetica,sans-serif}
 body{color:#16242f;padding:28px;font-size:13px}
 .barra-print{background:#0b3a5e;color:#fff;padding:12px 18px;border-radius:8px;display:flex;justify-content:space-between;align-items:center;margin-bottom:20px}
 .barra-print button{background:#fff;color:#0b3a5e;border:none;padding:9px 16px;border-radius:7px;font-weight:700;cursor:pointer;font-size:14px}
 .cab{display:flex;align-items:center;gap:16px;border-bottom:3px solid #0b3a5e;padding-bottom:14px;margin-bottom:6px}
 .cab .org{font-size:12px;color:#5b7183;text-transform:uppercase;letter-spacing:.05em;font-weight:700}
 .cab h1{font-size:18px;color:#0b3a5e;margin-top:2px}
 .cab h2{font-size:14px;color:#16242f;font-weight:600;margin-top:2px}
 .meta{color:#5b7183;font-size:12px;margin:10px 0 16px}
 .escola{margin:18px 0;page-break-inside:avoid}
 .escola h3{font-size:15px;color:#0b3a5e;border-bottom:1px solid #cdd8df;padding-bottom:4px}
 .escola .end{color:#5b7183;font-size:12px;margin:2px 0 8px}
 .sala{background:#eef3f6;color:#0b3a5e;font-weight:700;padding:6px 10px;border-radius:6px;margin:12px 0 6px}
 .sala .qtd{font-weight:400;color:#5b7183}
 table{width:100%;border-collapse:collapse;font-size:12px;margin-bottom:8px}
 th,td{border:1px solid #cdd8df;padding:6px 8px;text-align:left}
 th{background:#f3f6f9;color:#0b3a5e}
 tr:nth-child(even) td{background:#fafcfe}
 .rodape{margin-top:16px;color:#5b7183;font-size:11px}
 @media print{.barra-print{display:none}body{padding:0}}
</style></head><body>
<div class="barra-print"><span>Confira e use <b>Imprimir → Salvar como PDF</b>.</span><button onclick="window.print()">🖨️ Imprimir / Salvar PDF</button></div>
<div class="cab">${brasao}<div><div class="org">${e(concurso.orgao || 'Processo Seletivo')}</div><h1>${e(concurso.titulo || '')}</h1><h2>Locais de Prova${completa ? ' (uso interno)' : ''}</h2></div></div>
<div class="meta">Total alocados: <b>${rows.length}</b> &nbsp;·&nbsp; ${modo === 'agrupado' ? 'Agrupado por escola e sala' : 'Lista alfabética'} &nbsp;·&nbsp; Emitido em ${e(agora)}</div>
${body || '<p style="padding:16px;text-align:center">Nenhum candidato alocado ainda.</p>'}
<div class="rodape">${e(concurso.titulo || '')} — Locais de Prova · Gerado pelo Seletrix</div>
</body></html>`;
  res.send(html);
});

// Ata da Sala (abertura/encerramento + folha de ocorrências) — 2 páginas por sala
app.get('/admin/relatorio/ata.html', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const concurso = await lerConcursoPorChave(String(req.query.concurso || ''));
  if (!concurso) return res.status(400).send('Concurso inválido.');
  const salaId = parseInt(req.query.sala) || 0;
  const params = [concurso.id];
  let filtro = '';
  if (salaId) { params.push(salaId); filtro = ' AND s.id=$2'; }
  const { rows } = await pool.query(`SELECT s.id,s.nome,s.obs,s.capacidade, e.nome AS escola, e.endereco,
    (SELECT COUNT(*)::int FROM candidatos k WHERE k.sala_id=s.id) AS ocupacao
    FROM salas s JOIN escolas e ON e.id=s.escola_id WHERE e.concurso_id=$1${filtro} ORDER BY e.id, s.id`, params);
  const e = escapeHtml;
  const editalLinha = e(((concurso.titulo || '') + (concurso.orgao ? ' - ' + concurso.orgao : '')).toUpperCase());
  const linhaVazia = '<tr><td>&nbsp;</td><td>&nbsp;</td></tr>';
  function ataDaSala(s) {
    const cab = e(((s.nome || '') + (s.obs ? ' - ' + s.obs : '')).toUpperCase());
    const frente = `
<div class="pagina">
  <div class="tit">Ata de abertura e encerramento do edital</div>
  <div class="edital">${editalLinha}</div>
  <div class="salahdr">${cab}</div>
  <div class="escola">${e(s.escola || '')}</div>
  <div class="endereco">${e(s.endereco || '')}</div>
  <div class="turno">Turno _____________ — ______/______/__________</div>
  <div class="qtd">(${s.ocupacao} candidatos)</div>
  <div class="sec">ATA DE ABERTURA E ENCERRAMENTO DAS PROVAS E REGISTRO DE OCORRÊNCIAS.</div>
  <p class="texto">Aos ______ dias do mês de ________________ de __________, às ______ horas, na escola ${e(s.escola || '')}, foi(foram) aberto(s) por três candidatos, através deste Termo de Abertura, o envelope da ${cab}, contendo as provas da vaga acima descrita, conforme o edital de nº 01, verificando-se que o mesmo estava devidamente lacrado. Foram voluntários para a conferência os seguintes candidatos:</p>
  <div class="sub">ABERTURA DE ENVELOPE DE PROVAS COM GABARITOS (CARTÃO RESPOSTA).</div>
  <p class="txt2">Foram voluntários para a conferência os seguintes candidatos:</p>
  <table class="t2"><thead><tr><th>Nome do Candidato</th><th>Assinatura</th></tr></thead><tbody>${linhaVazia}${linhaVazia}${linhaVazia}</tbody></table>
  <table class="tpres"><tbody><tr>
    <td class="lbl">Candidatos Presentes</td><td class="pre">&nbsp;</td>
    <td class="lbl">Candidatos Ausentes</td><td class="pre">&nbsp;</td>
    <td class="lbl">Nº de Inclusões</td><td class="pre">&nbsp;</td>
  </tr></tbody></table>
  <p class="texto">Termo de Encerramento: Os três últimos candidatos, deu-se o fechamento do envelope de retorno das provas, lacrou-se o envelope e não havendo outros registros a serem informados, os três últimos candidatos, juntamente com os fiscais de sala assinam a presente ata de abertura, encerrando o registro de ocorrência de sala de provas.</p>
  <div class="sub">FECHAMENTO ENVELOPES DE GABARITOS (CARTÃO-RESPOSTA)</div>
  <p class="txt2">Foram voluntários para a conferência os seguintes, os 3 Últimos Candidatos:</p>
  <table class="t2"><thead><tr><th>Nome do Candidato</th><th>Assinatura</th></tr></thead><tbody>${linhaVazia}${linhaVazia}${linhaVazia}</tbody></table>
  <table class="t2"><thead><tr><th>Nome dos fiscais</th><th>Assinatura</th></tr></thead><tbody>${linhaVazia}${linhaVazia}</tbody></table>
  <table class="t2"><thead><tr><th>Coordenador/Auxiliar Coordenação</th><th>Assinatura</th></tr></thead><tbody>${linhaVazia}</tbody></table>
</div>`;
    let linhas = ''; for (let i = 0; i < 26; i++) linhas += '<div class="linha">&nbsp;</div>';
    const verso = `
<div class="pagina">
  <div class="tit">Ata de abertura e encerramento do edital</div>
  <div class="edital">${editalLinha}</div>
  <div class="ocor">RELATO DE OCORRÊNCIAS:</div>
  <div class="quadro">${linhas}</div>
</div>`;
    return frente + verso;
  }
  const corpo = rows.length ? rows.map(ataDaSala).join('') : '<p style="padding:20px;text-align:center">Nenhuma sala encontrada (cadastre salas e aloque candidatos).</p>';
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Ata da Sala</title>
<style>
 *{box-sizing:border-box;margin:0;padding:0;font-family:Arial,Helvetica,sans-serif}
 body{color:#111;font-size:12px;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
 @page{size:A4 portrait;margin:12mm}
 .barra-print{background:#0b3a5e;color:#fff;padding:12px 18px;display:flex;justify-content:space-between;align-items:center}
 .barra-print button{background:#fff;color:#0b3a5e;border:none;padding:9px 16px;border-radius:7px;font-weight:700;cursor:pointer;font-size:14px}
 .pagina{max-width:780px;margin:0 auto;padding:18px 24px}
 .tit{text-align:center;font-weight:700;font-size:13px}
 .edital{text-align:center;font-weight:700;font-size:12px;margin-top:4px;line-height:1.35}
 .salahdr{text-align:center;font-weight:700;font-size:17px;margin-top:12px}
 .escola{text-align:center;font-size:12px;margin-top:4px}
 .endereco{text-align:center;font-size:11px;color:#333}
 .turno{text-align:center;font-size:12px;margin-top:4px}
 .qtd{text-align:center;font-style:italic;font-size:12px;margin-top:2px}
 .sec{font-weight:700;margin:14px 0 6px;font-size:12px}
 .sub{font-weight:700;margin:12px 0 4px;font-size:12px}
 .texto{text-align:justify;line-height:1.5;margin:6px 0}
 .txt2{margin:4px 0}
 table{width:100%;border-collapse:collapse;margin:6px 0}
 .t2 th,.t2 td{border:1px solid #000;padding:7px 8px}
 .t2 th{text-align:center;background:#f0f0f0}
 .t2 td{height:26px}
 .tpres td{border:1px solid #000;padding:7px 8px}
 .tpres .lbl{font-weight:700;background:#f0f0f0;white-space:nowrap}
 .tpres .pre{width:70px}
 .ocor{text-align:center;font-weight:700;margin:14px 0 6px}
 .quadro{border:1px solid #000}
 .linha{border-bottom:1px solid #000;height:30px}
 @media print{
   .barra-print{display:none}
   .pagina{max-width:none;margin:0;padding:0}
   .pagina + .pagina{break-before:page;page-break-before:always}
   table,.escola,.quadro{break-inside:avoid}
 }
</style></head><body>
<div class="barra-print"><span>Confira e use <b>Imprimir → Salvar como PDF</b> (cada sala tem 2 páginas).</span><button onclick="window.print()">🖨️ Imprimir / Salvar PDF</button></div>
${corpo}
</body></html>`;
  res.send(html);
});

// ---- Listas operacionais (presença, frente de sala/prédio) ----
function relShell(tab, corpo) {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${tab}</title>
<style>
 *{box-sizing:border-box;margin:0;padding:0;font-family:Arial,Helvetica,sans-serif}
 body{color:#111;font-size:12px;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
 @page{size:A4 portrait;margin:12mm}
 .barra-print{background:#0b3a5e;color:#fff;padding:12px 18px;display:flex;justify-content:space-between;align-items:center}
 .barra-print button{background:#fff;color:#0b3a5e;border:none;padding:9px 16px;border-radius:7px;font-weight:700;cursor:pointer;font-size:14px}
 .pagina{max-width:780px;margin:0 auto;padding:18px 24px}
 .cab{display:flex;align-items:center;gap:14px;border-bottom:2px solid #0b3a5e;padding-bottom:10px;margin-bottom:10px}
 .cab img{height:56px;width:56px;object-fit:contain}
 .cab .org{font-size:11px;color:#5b7183;text-transform:uppercase;letter-spacing:.04em;font-weight:700}
 .cab h1{font-size:16px;color:#0b3a5e;margin-top:2px}
 .cab h2{font-size:13px;color:#111;font-weight:600;margin-top:2px}
 .salahdr{text-align:center;font-weight:700;font-size:22px;margin:10px 0 2px}
 .subhdr{text-align:center;font-size:13px;margin-bottom:2px}
 .qtd{text-align:center;font-style:italic;margin-bottom:8px}
 .linha-sala{font-weight:700;color:#0b3a5e;margin:6px 0}
 table{width:100%;border-collapse:collapse;margin:6px 0;font-size:12px}
 th,td{border:1px solid #000;padding:6px 8px;text-align:left}
 th{background:#eef3f6;color:#0b3a5e}
 .assin{width:45%}
 .rowtall td{height:30px}
 .num{width:36px;text-align:center}
 @media print{
   .barra-print{display:none}
   .pagina{max-width:none;margin:0;padding:0}
   .pagina + .pagina{break-before:page;page-break-before:always}
   tr{break-inside:avoid}
 }
</style></head><body>
<div class="barra-print"><span>Confira e use <b>Imprimir → Salvar como PDF</b>.</span><button onclick="window.print()">🖨️ Imprimir / Salvar PDF</button></div>
${corpo}
</body></html>`;
}
function cabHTML(concurso, docNome) {
  const e = escapeHtml;
  return `<div class="cab"><div><div class="org">${e(concurso.orgao || 'Processo Seletivo')}</div><h1>${e(concurso.titulo || '')}</h1><h2>${e(docNome)}</h2></div></div>`;
}
async function alocadosDoConcurso(concursoId, salaId) {
  const params = [concursoId]; let filtro = '';
  if (salaId) { params.push(salaId); filtro = ' AND s.id=$2'; }
  const { rows } = await pool.query(`SELECT k.nome,k.cpf,k.protocolo,k.cargo, s.id AS sala_id, s.nome AS sala, s.obs AS sala_obs, e.id AS escola_id, e.nome AS escola, e.endereco
    FROM candidatos k JOIN salas s ON s.id=k.sala_id JOIN escolas e ON e.id=s.escola_id WHERE k.concurso_id=$1${filtro} ORDER BY e.id, s.id, k.nome`, params);
  return rows;
}

app.get('/admin/relatorio/presenca.html', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const concurso = await lerConcursoPorChave(String(req.query.concurso || ''));
  if (!concurso) return res.status(400).send('Concurso inválido.');
  const rows = await alocadosDoConcurso(concurso.id, parseInt(req.query.sala) || 0);
  const e = escapeHtml; const bySala = {}, ord = [];
  rows.forEach((r) => { if (!bySala[r.sala_id]) { bySala[r.sala_id] = { r, cands: [] }; ord.push(r.sala_id); } bySala[r.sala_id].cands.push(r); });
  let corpo = '';
  if (!ord.length) corpo = `<div class="pagina">${cabHTML(concurso, 'Lista de Presença')}<p style="padding:16px">Nenhum candidato alocado.</p></div>`;
  ord.forEach((sid) => {
    const g = bySala[sid], s = g.r; let linhas = '';
    g.cands.forEach((c, i) => { linhas += `<tr class="rowtall"><td class="num">${i + 1}</td><td>${e(c.nome)}</td><td>${e(c.cpf)}</td><td class="assin"></td></tr>`; });
    corpo += `<div class="pagina">${cabHTML(concurso, 'Lista de Presença')}
      <div class="linha-sala">${e(s.escola)} — ${e(s.sala)}${s.sala_obs ? (' (' + e(s.sala_obs) + ')') : ''} &nbsp;·&nbsp; ${g.cands.length} candidato(s)</div>
      <table><thead><tr><th class="num">#</th><th>Nome</th><th>CPF</th><th class="assin">Assinatura</th></tr></thead><tbody>${linhas}</tbody></table></div>`;
  });
  res.send(relShell('Lista de Presença', corpo));
});

app.get('/admin/relatorio/frente-sala.html', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const concurso = await lerConcursoPorChave(String(req.query.concurso || ''));
  if (!concurso) return res.status(400).send('Concurso inválido.');
  const rows = await alocadosDoConcurso(concurso.id, parseInt(req.query.sala) || 0);
  const e = escapeHtml; const bySala = {}, ord = [];
  rows.forEach((r) => { if (!bySala[r.sala_id]) { bySala[r.sala_id] = { r, cands: [] }; ord.push(r.sala_id); } bySala[r.sala_id].cands.push(r); });
  let corpo = '';
  if (!ord.length) corpo = `<div class="pagina">${cabHTML(concurso, 'Frente de Sala')}<p style="padding:16px">Nenhum candidato alocado.</p></div>`;
  ord.forEach((sid) => {
    const g = bySala[sid], s = g.r; let linhas = '';
    g.cands.forEach((c, i) => { linhas += `<tr><td class="num">${i + 1}</td><td>${e(c.nome)}</td><td>${e(c.cpf)}</td><td>${e(c.cargo || '')}</td></tr>`; });
    corpo += `<div class="pagina">
      <div style="text-align:center">
        <div class="org" style="font-size:11px;color:#5b7183;text-transform:uppercase;font-weight:700">${e(concurso.orgao || '')}</div>
        <div style="font-size:13px">${e(concurso.titulo || '')}</div>
        <div style="font-weight:700;color:#0b3a5e;font-size:15px;margin-top:4px">FRENTE DE SALA</div>
      </div>
      <div class="salahdr">${e(((s.sala || '') + (s.sala_obs ? (' - ' + s.sala_obs) : '')).toUpperCase())}</div>
      <div class="subhdr">${e(s.escola)}</div>
      <div class="qtd">(${g.cands.length} candidatos)</div>
      <table><thead><tr><th class="num">#</th><th>Nome do Candidato</th><th>CPF</th><th>Cargo</th></tr></thead><tbody>${linhas}</tbody></table></div>`;
  });
  res.send(relShell('Frente de Sala', corpo));
});

// ---- Identificação de Sala (mapa de ambiente para a porta): sala em letras grandes + faixa de nomes por cargo ----
app.get('/admin/relatorio/identificacao-sala.html', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const concurso = await lerConcursoPorChave(String(req.query.concurso || ''));
  if (!concurso) return res.status(400).send('Concurso inválido.');
  const rows = await alocadosDoConcurso(concurso.id, parseInt(req.query.sala) || 0);
  const e = escapeHtml;
  const turno = String(req.query.turno || '').trim();
  const data = concurso.prova ? String(concurso.prova).trim() : '';
  const bySala = {}, ord = [];
  rows.forEach((r) => { if (!bySala[r.sala_id]) { bySala[r.sala_id] = { r, cands: [] }; ord.push(r.sala_id); } bySala[r.sala_id].cands.push(r); });
  const ini = (n) => String(n || '').trim().charAt(0).toUpperCase();
  let paginas = '';
  ord.forEach((sid) => {
    const g = bySala[sid], s = g.r;
    const porCargo = {}, cOrd = [];
    g.cands.forEach((c) => { const k = c.cargo || ''; if (!porCargo[k]) { porCargo[k] = []; cOrd.push(k); } porCargo[k].push(c); });
    cOrd.sort((a, b) => a.localeCompare(b, 'pt'));
    const faixas = cOrd.map((k) => {
      const l = porCargo[k].slice().sort((a, b) => String(a.nome).localeCompare(String(b.nome), 'pt'));
      const a = l[0].nome, z = l[l.length - 1].nome;
      return `<div class="fx"><div class="cg">${e(k || 'Candidatos')}</div>
        <div class="nm">Letra <b>${e(ini(a))}</b> de <b>${e(a)}</b> até letra <b>${e(ini(z))}</b> de <b>${e(z)}</b>
        <span class="q">(${l.length} candidato${l.length > 1 ? 's' : ''})</span></div></div>`;
    }).join('');
    const nomeSala = ((s.sala || '') + (s.sala_obs ? (' - ' + s.sala_obs) : '')).toUpperCase();
    const tam = nomeSala.length <= 12 ? 120 : nomeSala.length <= 20 ? 96 : nomeSala.length <= 30 ? 72 : 56;
    const linhaTD = [turno, data].filter(Boolean).join(' - ');
    paginas += `<div class="pg">
      <div class="t1">Identificação de Sala</div>
      <div class="t2">${e([concurso.titulo, concurso.orgao].filter(Boolean).join(' - '))}</div>
      <div class="sala" style="font-size:${tam}px">${/^SALA\b/.test(nomeSala) ? '' : 'SALA '}${e(nomeSala)}</div>
      <div class="loc">${e(s.escola || '')}${linhaTD ? (' | ' + e(linhaTD)) : ''}</div>
      ${s.endereco ? `<div class="end">${e(s.endereco)}</div>` : ''}
      <div class="faixas">${faixas}</div>
      <div class="tot">Quantidade de candidatos nesta sala: <b>${g.cands.length}</b></div>
    </div>`;
  });
  if (!ord.length) paginas = '<div class="pg"><p style="padding:16px">Nenhum candidato alocado.</p></div>';
  res.send(`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Identificação de Sala</title>
<style>
 *{box-sizing:border-box;margin:0;padding:0;font-family:Arial,Helvetica,sans-serif}
 body{color:#222;background:#fff}
 @page{size:A4 landscape;margin:10mm}
 .barra-print{background:#0b3a5e;color:#fff;padding:12px 18px;display:flex;justify-content:space-between;align-items:center;font-size:14px}
 .barra-print button{background:#fff;color:#0b3a5e;border:none;padding:9px 16px;border-radius:7px;font-weight:700;cursor:pointer;font-size:14px}
 .pg{width:277mm;min-height:180mm;margin:0 auto;padding:6mm 4mm;text-align:center;display:flex;flex-direction:column}
 .t1{font-size:15px;color:#111}
 .t2{font-size:16px;color:#444;margin-top:2px;text-transform:uppercase}
 .sala{font-weight:800;color:#3c3c3c;line-height:1.1;margin:18px 0 14px;word-break:break-word}
 .loc{font-size:18px;color:#333;text-transform:uppercase}
 .end{font-size:14px;color:#555;margin-top:3px}
 .faixas{text-align:left;margin:22px 6mm 0;flex:1}
 .fx{margin-bottom:14px}
 .cg{font-size:24px;color:#333}
 .nm{font-size:17px;margin-top:3px}
 .q{color:#666;font-size:14px;margin-left:6px}
 .tot{border:1.5px solid #4a6f8f;padding:8px;font-size:17px;margin:10px 6mm 0}
 @media print{ .barra-print{display:none} .pg{width:auto;margin:0;padding:0;min-height:185mm} .pg + .pg{break-before:page;page-break-before:always} }
</style></head><body>
<div class="barra-print"><span>Uma folha por sala, em A4 deitado. Use <b>Imprimir → Salvar como PDF</b>.</span><button onclick="window.print()">🖨️ Imprimir / Salvar PDF</button></div>
${paginas}
</body></html>`);
});

app.get('/admin/relatorio/frente-predio.html', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const concurso = await lerConcursoPorChave(String(req.query.concurso || ''));
  if (!concurso) return res.status(400).send('Concurso inválido.');
  const rows = await alocadosDoConcurso(concurso.id, 0);
  const e = escapeHtml; const byE = {}, ord = [];
  rows.forEach((r) => { if (!byE[r.escola_id]) { byE[r.escola_id] = { r, cands: [] }; ord.push(r.escola_id); } byE[r.escola_id].cands.push(r); });
  let corpo = '';
  if (!ord.length) corpo = `<div class="pagina">${cabHTML(concurso, 'Frente de Prédio')}<p style="padding:16px">Nenhum candidato alocado.</p></div>`;
  ord.forEach((eid) => {
    const g = byE[eid], s = g.r;
    g.cands.sort((a, b) => String(a.nome).localeCompare(String(b.nome), 'pt'));
    let linhas = '';
    g.cands.forEach((c, i) => { linhas += `<tr><td class="num">${i + 1}</td><td>${e(c.nome)}</td><td>${e(c.cargo || '')}</td><td>${e(c.sala)}${c.sala_obs ? (' (' + e(c.sala_obs) + ')') : ''}</td></tr>`; });
    corpo += `<div class="pagina">${cabHTML(concurso, 'Frente de Prédio — Locais de Prova')}
      <div class="linha-sala">${e(s.escola)}${s.endereco ? (' — ' + e(s.endereco)) : ''}</div>
      <table><thead><tr><th class="num">#</th><th>Nome</th><th>Cargo</th><th>Sala</th></tr></thead><tbody>${linhas}</tbody></table></div>`;
  });
  res.send(relShell('Frente de Prédio', corpo));
});

// ---- Cartões-resposta --------------------------------------
function cartaoShell(corpo) {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Cartões-Resposta</title>
<style>
 *{box-sizing:border-box;margin:0;padding:0;font-family:Arial,Helvetica,sans-serif}
 body{color:#1a2b4a;font-size:12px;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
 @page{size:A4 portrait;margin:8mm}
 .barra-print{background:#0b3a5e;color:#fff;padding:12px 18px;display:flex;justify-content:space-between;align-items:center}
 .barra-print button{background:#fff;color:#0b3a5e;border:none;padding:9px 16px;border-radius:7px;font-weight:700;cursor:pointer;font-size:14px}
 .pagina{width:190mm;margin:0 auto;padding:8mm 0}
 .cartao{position:relative;border:1.5px solid #1a2b4a;border-radius:8px;padding:16px 18px}
 .mark{position:absolute;width:28px;height:28px}
 .mark.tl{top:-2px;left:-2px;border-top:5px solid #111;border-left:5px solid #111}
 .mark.tr{top:-2px;right:-2px;border-top:5px solid #111;border-right:5px solid #111}
 .mark.bl{bottom:-2px;left:-2px;border-bottom:5px solid #111;border-left:5px solid #111}
 .mark.br{bottom:-2px;right:-2px;border-bottom:5px solid #111;border-right:5px solid #111}
 .topo{display:flex;gap:14px;align-items:stretch;margin-bottom:12px}
 .qr{flex:none;text-align:center;border:1px solid #1a2b4a;border-radius:6px;padding:8px}
 .qr svg{width:108px;height:108px;display:block}
 .qr .idnum{font-size:8px;margin-top:5px;line-height:1.3}
 .dados{flex:1;border:1px solid #1a2b4a;border-radius:6px;padding:12px 14px;font-size:12px;line-height:2}
 .dados .l1{font-weight:700}
 .dados .assin{margin-top:8px;border-top:1px dashed #8a99b3;padding-top:8px;font-size:11px}
 .assin-linha{height:30px;border-bottom:1px solid #1a2b4a;margin-top:18px}
 .ausente{flex:none;width:132px;border:1px solid #1a2b4a;border-radius:6px;padding:10px 8px;text-align:center;font-size:9px;display:flex;flex-direction:column;justify-content:center;gap:6px}
 .ausente .lbl{font-weight:700;text-transform:uppercase;letter-spacing:.03em;color:#5b7183}
 .ausente .nome{font-weight:700;font-size:11px}
 .ausente .bolha{width:30px;height:30px;border:2px solid #1a2b4a;border-radius:50%;margin:2px auto 0}
 .meio{display:flex;gap:14px;align-items:center;margin:0 0 14px;border:1px solid #1a2b4a;border-radius:6px;padding:10px 14px}
 .idbox{flex:1;text-align:center;font-size:9px;font-weight:700;letter-spacing:.03em}
 .idbox .idcode{display:inline-block;margin-top:5px;font-size:17px;letter-spacing:3px}
 .instr{flex:1.3;font-size:9px;line-height:1.6;border-left:1px solid #cdd8df;padding-left:14px}
 .grade{display:flex;gap:64px;justify-content:center;margin-top:6px}
 .col{flex:none}
 .qrow{display:flex;align-items:center;gap:6px;margin:5px 0}
 .qn{width:26px;text-align:right;font-weight:700;font-size:12px}
 .opt{display:inline-flex;align-items:center;justify-content:center;width:19px;height:19px;border:1.3px solid #1a2b4a;border-radius:50%;font-size:10px;color:#1a2b4a}
 @media print{
   .barra-print{display:none}
   .pagina{width:auto;margin:0;padding:0}
   .pagina + .pagina{break-before:page;page-break-before:always}
   .cartao{break-inside:avoid}
 }
</style></head><body>
<div class="barra-print"><span>Confira e use <b>Imprimir → Salvar como PDF</b> (1 cartão por página).</span><button onclick="window.print()">🖨️ Imprimir / Salvar PDF</button></div>
${corpo}
</body></html>`;
}
app.get('/admin/relatorio/cartoes.html', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const concurso = await lerConcursoPorChave(String(req.query.concurso || ''));
  if (!concurso) return res.status(400).send('Concurso inválido.');
  const salaId = parseInt(req.query.sala) || 0;
  const cargo = req.query.cargo || '';
  const questoes = Math.min(120, Math.max(1, parseInt(req.query.questoes) || 30));
  const alternativas = Math.min(6, Math.max(2, parseInt(req.query.alternativas) || 4));
  const params = [concurso.id]; let filtro = '';
  if (salaId) { params.push(salaId); filtro += ' AND s.id=$' + params.length; }
  if (cargo) { params.push(cargo); filtro += ' AND k.cargo=$' + params.length; }
  const { rows } = await pool.query(`SELECT k.nome,k.cpf,k.protocolo,k.cargo, s.nome AS sala, s.obs AS sala_obs, e.nome AS escola, e.endereco AS escola_end
    FROM candidatos k JOIN salas s ON s.id=k.sala_id JOIN escolas e ON e.id=s.escola_id
    WHERE k.concurso_id=$1${filtro} ORDER BY e.id, s.id, k.nome`, params);
  const e = escapeHtml;
  const letras = ['A', 'B', 'C', 'D', 'E', 'F'];
  const fmtData = (v) => { v = String(v || '').trim(); const m = v.match(/^(\d{4})-(\d{2})-(\d{2})$/); return m ? (m[3] + '/' + m[2] + '/' + m[1]) : v; };
  const turnoTxt = e(String(req.query.turno || '').trim() || '____________');
  const dataTxt = e(fmtData(req.query.data) || (concurso.prova ? String(concurso.prova) : '____/____/________'));
  const qrs = await Promise.all(rows.map((r) => QRCode.toString(String(r.protocolo || ''), { type: 'svg', margin: 0, width: 108 }).catch(() => '')));
  function opts() { let s = ''; for (let a = 0; a < alternativas; a++) s += `<span class="opt">${letras[a]}</span>`; return s; }
  function grade() {
    const meta = Math.ceil(questoes / 2); let c1 = '', c2 = '';
    for (let q = 1; q <= questoes; q++) { const row = `<div class="qrow"><span class="qn">${q}</span>${opts()}</div>`; if (q <= meta) c1 += row; else c2 += row; }
    return `<div class="grade"><div class="col">${c1}</div><div class="col">${c2}</div></div>`;
  }
  let corpo = '';
  if (!rows.length) corpo = `<div class="pagina"><p style="padding:20px">Nenhum candidato alocado com esses filtros.</p></div>`;
  rows.forEach((r, i) => {
    const salaTxt = e(((r.sala || '') + (r.sala_obs ? (' - ' + r.sala_obs) : '')).toUpperCase());
    corpo += `<div class="pagina"><div class="cartao">
      <span class="mark tl"></span><span class="mark tr"></span><span class="mark bl"></span><span class="mark br"></span>
      <div class="topo">
        <div class="qr">${qrs[i]}<div class="idnum">INSCRIÇÃO<br><b>${e(r.protocolo || '')}</b></div></div>
        <div class="dados">
          <div class="l1">EDITAL: ${e(concurso.titulo || '')} &nbsp;•&nbsp; TURNO: ${turnoTxt}</div>
          <div>${e(concurso.orgao || '')}</div>
          <div>LOCAL: <b>${e(String(r.escola || '').toUpperCase())}</b>${r.escola_end ? (' &nbsp;<span style="font-size:10px">(' + e(r.escola_end) + ')</span>') : ''}</div>
          <div><b>${/^SALA\b/.test(salaTxt) ? '' : 'SALA '}${salaTxt}</b> &nbsp;•&nbsp; DATA: ${dataTxt}</div>
          <div>CANDIDATO: <b>${e(r.nome || '')}</b></div>
          <div>CPF: ${e(r.cpf || '')} &nbsp;•&nbsp; INSCRIÇÃO: ${e(r.protocolo || '')}</div>
          <div>CARGO: <b>${e(r.cargo || '')}</b></div>
          <div class="assin">ASSINATURA DO CANDIDATO:<div class="assin-linha"></div></div>
        </div>
        <div class="ausente">
          <div class="lbl">Uso do fiscal de sala</div>
          <div class="nome">Candidato Ausente</div>
          <div>Preencha se faltou:</div>
          <div class="bolha"></div>
        </div>
      </div>
      <div class="meio">
        <div class="idbox">CÓDIGO DE IDENTIFICAÇÃO — NÃO RASURAR<br><span class="idcode">${e(r.protocolo || '')}</span></div>
        <div class="instr"><b>INSTRUÇÕES DE PREENCHIMENTO</b><br>• Não rasure o cartão-resposta. • Use somente caneta azul ou preta. • Preencha todo o círculo: ●</div>
      </div>
      ${grade()}
    </div></div>`;
  });
  res.send(cartaoShell(corpo));
});

// ---- Etiquetas de malote (Pimaco A4350: 2x5, 99x55,8mm) ----
app.get('/admin/relatorio/etiquetas.html', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const concurso = await lerConcursoPorChave(String(req.query.concurso || ''));
  if (!concurso) return res.status(400).send('Concurso inválido.');
  const e = escapeHtml;
  const turno = e(String(req.query.turno || '').trim() || '________');
  const data = e(concurso.prova ? String(concurso.prova) : '____/____/____');
  const { rows } = await pool.query(`SELECT k.cargo, s.id AS sala_id, s.nome AS sala, s.obs, e.id AS escola_id, e.nome AS escola, e.endereco
    FROM candidatos k JOIN salas s ON s.id=k.sala_id JOIN escolas e ON e.id=s.escola_id
    WHERE k.concurso_id=$1 ORDER BY e.id, s.id`, [concurso.id]);
  // agrupa por sala: qtd + cargos distintos
  const bySala = {}, ord = [];
  rows.forEach((r) => {
    if (!bySala[r.sala_id]) { bySala[r.sala_id] = { r, qtd: 0, cargos: new Set() }; ord.push(r.sala_id); }
    bySala[r.sala_id].qtd++; if (r.cargo) bySala[r.sala_id].cargos.add(r.cargo);
  });
  // Cada sala gera duas etiquetas lado a lado: o pacote que vai para a sala e o envelope de devolução.
  const tipo = String(req.query.tipo || 'ambas');
  const TIPOS = {
    envio: { tit: 'PACOTE DE PROVAS', cls: 'env', itens: ['Caderno de prova', 'Cartão-resposta'] },
    devolucao: { tit: 'MATERIAL DE DEVOLUÇÃO', cls: 'dev', itens: ['Cartão-resposta', 'Ata de sala', 'Lista de presença'] },
  };
  const usar = tipo === 'envio' ? ['envio'] : tipo === 'devolucao' ? ['devolucao'] : ['envio', 'devolucao'];
  const etiquetas = [];
  ord.forEach((sid) => {
    const g = bySala[sid], s = g.r;
    const salaTxt = ((s.sala || '') + (s.obs ? (' - ' + s.obs) : '')).toUpperCase();
    const cargos = Array.from(g.cargos).sort().join(', ');
    usar.forEach((k) => {
      const t = TIPOS[k];
      etiquetas.push(`<div class="etq ${t.cls}">
      <div class="tit">${t.tit}</div>
      <div class="conc">${e(concurso.titulo || '')}</div>
      <div class="row"><b>Escola:</b> ${e(s.escola || '')}</div>
      <div class="row"><b>Sala:</b> <span class="sala">${e(salaTxt)}</span></div>
      <div class="row"><b>Período:</b> ${turno} &nbsp; <b>Data:</b> ${data} &nbsp; <b>Candidatos:</b> ${g.qtd}</div>
      ${cargos ? `<div class="row cg"><b>Cargos:</b> ${e(cargos)}</div>` : ''}
      <div class="itens">${t.itens.map((x) => '☐ ' + x).join(' &nbsp; + &nbsp; ')}</div>
    </div>`);
    });
  });
  // páginas de 10 etiquetas
  let corpo = '';
  if (!etiquetas.length) corpo = '<div class="folha"><div class="etq">Nenhuma sala com candidatos alocados.</div></div>';
  for (let i = 0; i < etiquetas.length; i += 10) corpo += `<div class="folha">${etiquetas.slice(i, i + 10).join('')}</div>`;
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Etiquetas dos Pacotes</title>
<style>
 *{box-sizing:border-box;margin:0;padding:0;font-family:Arial,Helvetica,sans-serif}
 body{color:#1a2b4a;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
 @page{size:A4;margin:0}
 .barra-print{background:#0b3a5e;color:#fff;padding:12px 18px;display:flex;justify-content:space-between;align-items:center}
 .barra-print button{background:#fff;color:#0b3a5e;border:none;padding:9px 16px;border-radius:7px;font-weight:700;cursor:pointer;font-size:14px}
 .folha{width:210mm;min-height:297mm;padding:9mm 5mm 0;margin:0 auto;display:grid;grid-template-columns:repeat(2,99mm);grid-auto-rows:55.8mm;column-gap:2mm;row-gap:0;background:#fff}
 .etq{padding:4mm 5mm;overflow:hidden;border:1px dashed #e2e6ea;display:flex;flex-direction:column;justify-content:center;text-align:left;gap:1.2mm}
 .etq .tit{font-size:15px;font-weight:800;text-align:center;color:#fff;background:#0b2a4a;border-radius:3px;padding:2px 0;letter-spacing:.04em}
 .etq.dev .tit{background:#a12626}
 .etq .conc{font-size:8.5px;text-align:center;color:#5b7183;font-weight:700;text-transform:uppercase;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
 .etq .row{font-size:10.5px;line-height:1.25}
 .etq .row.cg{font-size:9px;max-height:2.6em;overflow:hidden}
 .etq .sala{font-size:15px;font-weight:800;color:#0b2a4a}
 .etq .itens{font-size:11px;font-weight:700;border:1.3px solid #0b2a4a;border-radius:3px;padding:2px 4px;text-align:center}
 .etq.dev .itens{border-color:#a12626;color:#a12626}
 @media print{.barra-print{display:none} .etq{border:none} .folha + .folha{break-before:page;page-break-before:always}}
</style></head><body>
<div class="barra-print"><span>Etiquetas Pimaco A4350 (10 por folha) — na mesma linha, à esquerda o pacote de provas e à direita a devolução da mesma sala. <b>Imprima em escala 100%</b> e teste antes numa folha comum.</span><button onclick="window.print()">🖨️ Imprimir / Salvar PDF</button></div>
${corpo}
</body></html>`;
  res.send(html);
});

// ---- Banco de Questões (admin) -----------------------------
app.get('/admin/questoes.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ questoes: [] });
  const q = req.query; const where = []; const params = [];
  if (q.empresa) { params.push(parseInt(q.empresa)); where.push('(qa.empresa_id=$' + params.length + ' OR qa.empresa_id IS NULL)'); }
  if (q.concurso) { params.push(parseInt(q.concurso)); where.push('qa.concurso_id=$' + params.length); }
  if (q.disciplina) { params.push('%' + q.disciplina + '%'); where.push('qa.disciplina ILIKE $' + params.length); }
  if (q.nivel) { params.push(q.nivel); where.push('qa.nivel=$' + params.length); }
  if (q.cargo) { params.push('%' + q.cargo + '%'); where.push('(qa.cargo ILIKE $' + params.length + ' OR qa.cargos ILIKE $' + params.length + ')'); }
  if (q.busca) { params.push('%' + q.busca + '%'); where.push('qa.enunciado ILIKE $' + params.length); }
  if (q.professor) { params.push(parseInt(q.professor)); where.push('qa.professor_id=$' + params.length); }
  const w = where.length ? ('WHERE ' + where.join(' AND ')) : '';
  const { rows } = await pool.query(`SELECT qa.id,qa.enunciado,qa.alternativas,qa.correta,qa.disciplina,qa.nivel,qa.cargo,qa.cargos,
    qa.empresa_id,qa.concurso_id,(qa.imagem_dados IS NOT NULL) AS tem_imagem, p.nome AS autor, c.titulo AS concurso_titulo
    FROM questoes qa LEFT JOIN professores p ON p.id=qa.professor_id LEFT JOIN concursos c ON c.id=qa.concurso_id
    ${w} ORDER BY qa.id DESC LIMIT 500`, params);
  res.json({ questoes: rows.map((r) => {
    let a = []; try { a = JSON.parse(r.alternativas || '[]'); } catch {}
    let cg = []; try { cg = JSON.parse(r.cargos || '[]'); } catch {}
    if (!cg.length && r.cargo) cg = [r.cargo];
    return { id: r.id, enunciado: r.enunciado, alternativas: a, correta: r.correta, disciplina: r.disciplina, nivel: r.nivel,
      cargo: r.cargo, cargos: cg, empresa_id: r.empresa_id, concurso_id: r.concurso_id, concurso_titulo: r.concurso_titulo || '',
      tem_imagem: r.tem_imagem, autor: r.autor || '' };
  }) });
});
app.post('/admin/questao', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const b = req.body || {};
  const enunciado = String(b.enunciado || '').trim();
  const alts = Array.isArray(b.alternativas) ? b.alternativas.map((x) => String(x || '').trim()).filter((x) => x !== '') : [];
  const correta = Math.max(0, Math.min(alts.length - 1, parseInt(b.correta) || 0));
  if (!enunciado) return res.status(400).json({ erro: 'Informe o enunciado.' });
  if (alts.length < 2) return res.status(400).json({ erro: 'Informe pelo menos 2 alternativas.' });
  const disc = String(b.disciplina || '').trim().slice(0, 120);
  const nivel = String(b.nivel || '').trim().slice(0, 40);
  const cargo = String(b.cargo || '').trim().slice(0, 120);
  if (b.id) {
    await pool.query('UPDATE questoes SET enunciado=$1,alternativas=$2,correta=$3,disciplina=$4,nivel=$5,cargo=$6 WHERE id=$7', [enunciado, JSON.stringify(alts), correta, disc, nivel, cargo, b.id]);
    return res.json({ ok: true, id: b.id });
  }
  const empQ = parseInt(b.empresa_id) || null;
  const r = await pool.query('INSERT INTO questoes (enunciado,alternativas,correta,disciplina,nivel,cargo,empresa_id) VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7,(SELECT id FROM empresas ORDER BY id LIMIT 1))) RETURNING id', [enunciado, JSON.stringify(alts), correta, disc, nivel, cargo, empQ]);
  res.json({ ok: true, id: r.rows[0].id });
});
app.delete('/admin/questao/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  await pool.query('DELETE FROM questoes WHERE id=$1', [req.params.id]); res.json({ ok: true });
});
app.post('/admin/questao/:id/imagem', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const buf = decodeB64((req.body || {}).dataBase64);
  if (!buf) return res.status(400).json({ erro: 'Selecione uma imagem.' });
  const mime = mimeDe(buf);
  if (mime !== 'image/jpeg' && mime !== 'image/png') return res.status(400).json({ erro: 'Envie JPG ou PNG.' });
  if (buf.length > 3 * 1024 * 1024) return res.status(400).json({ erro: 'Imagem muito grande (máx. 3 MB).' });
  await pool.query('UPDATE questoes SET imagem_mime=$1,imagem_dados=$2 WHERE id=$3', [mime, buf, req.params.id]);
  res.json({ ok: true });
});
app.post('/admin/questao/:id/imagem/remover', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  await pool.query('UPDATE questoes SET imagem_mime=NULL,imagem_dados=NULL WHERE id=$1', [req.params.id]); res.json({ ok: true });
});
app.get('/admin/questao/:id/imagem', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const { rows } = await pool.query('SELECT imagem_mime,imagem_dados FROM questoes WHERE id=$1', [req.params.id]);
  if (!rows.length || !rows[0].imagem_dados) return res.status(404).send('Sem imagem.');
  res.setHeader('Content-Type', rows[0].imagem_mime || 'image/png');
  res.send(rows[0].imagem_dados);
});

// ---- Geração do caderno de prova ---------------------------
app.get('/admin/prova.html', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const concurso = await lerConcursoPorChave(String(req.query.concurso || ''));
  const titulo = String(req.query.titulo || 'Prova Objetiva').slice(0, 160);
  const ids = String(req.query.ids || '').split(',').map((x) => parseInt(x)).filter(Boolean);
  if (!ids.length) return res.status(400).send('Selecione ao menos uma questão.');
  const { rows } = await pool.query('SELECT id,enunciado,alternativas,imagem_mime,imagem_dados FROM questoes WHERE id = ANY($1::int[])', [ids]);
  const byId = {}; rows.forEach((r) => byId[r.id] = r);
  const ordered = ids.map((i) => byId[i]).filter(Boolean);
  const e = escapeHtml;
  let body = '';
  ordered.forEach((q, idx) => {
    let alts = []; try { alts = JSON.parse(q.alternativas || '[]'); } catch {}
    const img = q.imagem_dados ? `<div class="qimg"><img src="data:${q.imagem_mime || 'image/png'};base64,${Buffer.from(q.imagem_dados).toString('base64')}"></div>` : '';
    const altHtml = alts.map((a, i) => `<div class="alt"><span class="letra">${String.fromCharCode(65 + i)})</span> ${e(a)}</div>`).join('');
    body += `<div class="questao"><div class="enun"><span class="qnum">${idx + 1}.</span> ${e(q.enunciado)}</div>${img}<div class="alts">${altHtml}</div></div>`;
  });
  const org = concurso ? e(concurso.orgao || '') : '';
  const edital = concurso ? e(concurso.titulo || '') : '';
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${e(titulo)}</title>
<style>
 *{box-sizing:border-box;margin:0;padding:0;font-family:Arial,Helvetica,sans-serif}
 body{color:#111;font-size:12px;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
 @page{size:A4 portrait;margin:14mm}
 .barra-print{background:#0b3a5e;color:#fff;padding:12px 18px;display:flex;justify-content:space-between;align-items:center}
 .barra-print button{background:#fff;color:#0b3a5e;border:none;padding:9px 16px;border-radius:7px;font-weight:700;cursor:pointer;font-size:14px}
 .folha{max-width:780px;margin:0 auto;padding:16px 18px}
 .cab{text-align:center;border-bottom:2px solid #0b3a5e;padding-bottom:10px;margin-bottom:10px}
 .cab .org{font-size:12px;color:#5b7183;text-transform:uppercase;letter-spacing:.04em;font-weight:700}
 .cab .edital{font-size:15px;color:#0b3a5e;font-weight:700;margin-top:2px}
 .cab .tprova{font-size:13px;font-weight:600;margin-top:2px}
 .idbox{border:1px solid #000;border-radius:4px;padding:10px 12px;margin-bottom:16px;font-size:11px;line-height:2.1}
 .questao{margin-bottom:16px;break-inside:avoid;page-break-inside:avoid}
 .enun{font-size:12px;line-height:1.55;text-align:justify}
 .qnum{font-weight:700}
 .qimg{margin:8px 0}
 .qimg img{max-width:75%;max-height:60mm;display:block}
 .alts{margin-top:6px}
 .alt{font-size:12px;margin:4px 0;padding-left:20px;line-height:1.4}
 .letra{font-weight:700}
 @media print{.barra-print{display:none} .folha{max-width:none;margin:0;padding:0}}
</style></head><body>
<div class="barra-print"><span>Confira e use <b>Imprimir → Salvar como PDF</b>.</span><button onclick="window.print()">🖨️ Imprimir / Salvar PDF</button></div>
<div class="folha">
  <div class="cab"><div class="org">${org}</div><div class="edital">${edital}</div><div class="tprova">${e(titulo)}</div></div>
  <div class="idbox">
    <div>NOME: ____________________________________________________________</div>
    <div>INSCRIÇÃO: ____________________ &nbsp; SALA: ____________ &nbsp; ASSINATURA: ____________________</div>
  </div>
  ${body}
</div>
</body></html>`;
  res.send(html);
});

// ---- Importar candidatos (planilha) ------------------------
app.post('/admin/concurso/:id/importar', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const cid = parseInt(req.params.id);
  const b = req.body || {};
  const lista = Array.isArray(b.candidatos) ? b.candidatos : [];
  if (!lista.length) return res.status(400).json({ erro: 'Nenhum candidato para importar.' });
  const status = (b.status === 'pago') ? 'pago' : 'inscrito';
  const ex = await pool.query('SELECT cpf FROM candidatos WHERE concurso_id=$1', [cid]);
  const existentes = new Set(ex.rows.map((r) => soDigitos(r.cpf)));
  const vistos = new Set();
  const parseNasc = (v) => {
    v = String(v || '').trim(); if (!v) return null;
    let m = v.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return m[1] + '-' + m[2] + '-' + m[3];
    m = v.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); if (m) return m[3] + '-' + m[2].padStart(2, '0') + '-' + m[1].padStart(2, '0');
    return null;
  };
  let importados = 0, pulados = 0, semData = 0, logins = 0;
  for (const row of lista) {
    const nome = String(row.nome || '').trim();
    const cpf = soDigitos(row.cpf);
    if (!nome || cpf.length !== 11) { pulados++; continue; }
    if (existentes.has(cpf) || vistos.has(cpf)) { pulados++; continue; }
    vistos.add(cpf);
    const cargo = String(row.cargo || '').trim() || 'Não informado';
    const pcd = /^(sim|s|true|1|x|pcd)$/i.test(String(row.pcd || '').trim());
    const nasc = parseNasc(row.nascimento);
    await pool.query(
      `INSERT INTO candidatos (nome,cpf,nascimento,email,telefone,sexo,cargo,pcd,nome_social,cidade,uf,concurso_id,status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [nome, cpf, nasc, String(row.email || '').trim() || null, String(row.telefone || '').trim() || null,
       String(row.sexo || '').trim() || null, cargo, pcd, String(row.nome_social || '').trim() || null,
       String(row.cidade || '').trim() || null, String(row.uf || '').trim().toUpperCase().slice(0, 2) || null, cid, status]);
    importados++;
    // Login da área do candidato: CPF + senha = data de nascimento (só dígitos, DDMMAAAA)
    if (nasc) {
      const senhaNasc = senhaDeNascimento(nasc);
      const r = await pool.query('INSERT INTO candidato_login (cpf,senha_hash,nome) VALUES ($1,$2,$3) ON CONFLICT (cpf) DO NOTHING', [cpf, hashSenha(senhaNasc), nome]);
      if (r.rowCount) logins++;
    } else semData++;
  }
  await pool.query("UPDATE candidatos SET protocolo='SLX2026'||LPAD(id::text,5,'0') WHERE concurso_id=$1 AND (protocolo IS NULL OR protocolo='')", [cid]);
  res.json({ ok: true, importados, pulados, logins, semData });
});

// Gera logins (senha = data de nascimento) para candidatos já importados que ainda não têm acesso
app.post('/admin/concurso/:id/gerar-logins', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const cid = parseInt(req.params.id);
  const { rows } = await pool.query(`SELECT k.cpf, k.nome, k.nascimento FROM candidatos k
    LEFT JOIN candidato_login l ON l.cpf=k.cpf WHERE k.concurso_id=$1 AND l.cpf IS NULL`, [cid]);
  let criados = 0, semData = 0;
  for (const c of rows) {
    if (!c.nascimento) { semData++; continue; }
    const senhaNasc = senhaDeNascimento(String(c.nascimento).slice(0, 10));
    const r = await pool.query('INSERT INTO candidato_login (cpf,senha_hash,nome) VALUES ($1,$2,$3) ON CONFLICT (cpf) DO NOTHING', [soDigitos(c.cpf), hashSenha(senhaNasc), c.nome]);
    if (r.rowCount) criados++;
  }
  res.json({ ok: true, criados, semData, semAcesso: rows.length });
});

// ---- Prova Online ------------------------------------------
function gerarCodigo() { const c = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let s = ''; for (let i = 0; i < 6; i++) s += c[Math.floor(Math.random() * c.length)]; return s; }
function restanteSeg(a) { if (!a.iniciado_em) return a.duracao_min * 60; const fim = new Date(a.iniciado_em).getTime() + a.duracao_min * 60000; return Math.max(0, Math.floor((fim - Date.now()) / 1000)); }
async function questoesParaProva(qids) {
  if (!qids.length) return [];
  const { rows } = await pool.query('SELECT id,enunciado,alternativas,imagem_mime,imagem_dados FROM questoes WHERE id = ANY($1::int[])', [qids]);
  const byId = {}; rows.forEach((r) => byId[r.id] = r);
  return qids.map((i) => byId[i]).filter(Boolean).map((q) => { let a = []; try { a = JSON.parse(q.alternativas || '[]'); } catch {} return { id: q.id, enunciado: q.enunciado, alternativas: a, imagem: q.imagem_dados ? ('data:' + (q.imagem_mime || 'image/png') + ';base64,' + Buffer.from(q.imagem_dados).toString('base64')) : null }; });
}
async function finalizarProva(a) {
  let resp = {}; try { resp = JSON.parse(a.respostas || '{}'); } catch {}
  let nota = 0;
  if (a.tipo === 'pdf') {
    let gab = []; try { gab = JSON.parse(a.gabarito || '[]'); } catch {}
    for (let i = 0; i < gab.length; i++) { if (gab[i] != null && gab[i] !== '' && String(resp[i + 1]) === String(gab[i])) nota++; }
  } else {
    let qids = []; try { qids = JSON.parse(a.questao_ids || '[]'); } catch {}
    if (qids.length) { const c = await pool.query('SELECT id,correta FROM questoes WHERE id = ANY($1::int[])', [qids]); c.rows.forEach((q) => { if (String(resp[q.id]) === String(q.correta)) nota++; }); }
  }
  await pool.query("UPDATE prova_respostas SET status='finalizado', finalizado_em=now(), nota=$1 WHERE id=$2", [nota, a.id]);
  a.status = 'finalizado'; a.nota = nota; return nota;
}
function fmtDTBR(s) { const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/); return m ? (m[3] + '/' + m[2] + '/' + m[1] + ' às ' + m[4] + ':' + m[5]) : s; }
function janelaEntrada(a) {
  if (!a.inicio_em) return { pode: true };
  const ini = new Date(a.inicio_em + ':00-03:00').getTime();
  const now = Date.now();
  if (now < ini) return { pode: false, motivo: 'antes' };
  // Fechamento: preferimos o horário explícito (entrada_fim). Se não houver,
  // caímos na tolerância antiga em minutos (provas criadas antes desta mudança).
  if (a.entrada_fim) {
    const fim = new Date(a.entrada_fim + ':00-03:00').getTime();
    if (now > fim) return { pode: false, motivo: 'encerrado' };
  } else if (a.tolerancia_min > 0) {
    const fim = ini + a.tolerancia_min * 60000;
    if (now > fim) return { pode: false, motivo: 'encerrado' };
  }
  return { pode: true };
}
// Acesso à prova: CPF + data de nascimento (DDMMAAAA), igual à Área do Candidato.
// O código aleatório antigo continua gravado na coluna 'codigo', mas não é mais exigido.
const SQL_PROVA_SEL = `SELECT pr.*, p.titulo,p.duracao_min,p.max_saidas,p.questao_ids,p.ativa,p.inicio_em,p.tolerancia_min,p.entrada_fim,
      p.tipo,p.num_questoes,p.num_alternativas,p.gabarito,(p.pdf_dados IS NOT NULL) AS tem_pdf, k.nome,
      c.titulo AS concurso_titulo, e.nome AS empresa_nome
    FROM prova_respostas pr JOIN provas_online p ON p.id=pr.prova_id JOIN candidatos k ON k.id=pr.candidato_id
    LEFT JOIN concursos c ON c.id=p.concurso_id LEFT JOIN empresas e ON e.id=c.empresa_id`;

// Cria a linha de acesso de quem ainda não tem, para provas ativas do concurso do candidato.
// Evita o candidato ficar barrado no dia da prova porque alguém esqueceu de clicar em "Gerar acessos".
// Comparação de cargo entre a planilha importada e o cadastro do concurso.
// A planilha quase nunca vem igual ("ANALISTA JUDICIÁRIO" x "Analista Judiciario"),
// então normalizamos: sem acento, minúsculo, sem espaço sobrando.
function normCargoSQL(expr) {
  return `lower(btrim(regexp_replace(translate(COALESCE(${expr},''),
    'ÁÀÂÃÄáàâãäÉÈÊËéèêëÍÌÎÏíìîïÓÒÔÕÖóòôõöÚÙÛÜúùûüÇçÑñ',
    'AAAAAaaaaaEEEEeeeeIIIIiiiiOOOOOoooooUUUUuuuuCcNn'), '\\s+', ' ', 'g')))`;
}
function normCargoJS(s) {
  return String(s == null ? '' : s).normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ').trim().toLowerCase();
}

async function garantirAcessos(cpf, nasc) {
  // Prova com cargos definidos só libera para quem tem um desses cargos.
  // Prova com a lista vazia continua valendo para todos (provas antigas).
  // NULLIF/COALESCE garantem um JSON válido antes do cast: o OR do Postgres não
  // faz curto-circuito, e um '' na coluna quebraria a consulta inteira.
  try {
    await pool.query(`INSERT INTO prova_respostas (prova_id, candidato_id, codigo)
      SELECT p.id, k.id, ''
        FROM candidatos k JOIN provas_online p ON p.concurso_id = k.concurso_id
       WHERE k.cpf=$1 AND k.nascimento IS NOT NULL AND to_char(k.nascimento,'DDMMYYYY')=$2 AND p.ativa=TRUE
         AND (jsonb_array_length(COALESCE(NULLIF(p.cargos,''),'[]')::jsonb) = 0
              OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(COALESCE(NULLIF(p.cargos,''),'[]')::jsonb) AS x(c)
                          WHERE ${normCargoSQL('x.c')} = ${normCargoSQL('k.cargo')}))
      ON CONFLICT (prova_id, candidato_id) DO NOTHING`, [cpf, nasc]);
  } catch (e) { console.error('garantirAcessos:', e.message); }
}

async function provasDoCandidato(cpf, senha) {
  cpf = soDigitos(cpf);
  const nasc = soDigitos(senha || ''); // aceita 01/01/1990 ou 01011990
  if (cpf.length !== 11 || nasc.length !== 8) return [];
  await garantirAcessos(cpf, nasc);
  const { rows } = await pool.query(`${SQL_PROVA_SEL}
    WHERE k.cpf=$1 AND k.nascimento IS NOT NULL AND to_char(k.nascimento,'DDMMYYYY')=$2
    ORDER BY p.ativa DESC, pr.prova_id DESC`, [cpf, nasc]);
  return rows;
}

async function autenticaProva(cpf, senha, provaId) {
  const rows = await provasDoCandidato(cpf, senha);
  if (!rows.length) return null;
  const pid = parseInt(provaId) || 0;
  if (pid) return rows.find((r) => r.prova_id === pid) || null;
  return rows.length === 1 ? rows[0] : null; // ambíguo: o front precisa escolher
}
async function refreshTempo(a) { if (a.status === 'em_andamento' && a.iniciado_em && restanteSeg(a) <= 0) await finalizarProva(a); return a; }

// Admin: gerenciar provas online
app.get('/admin/provas.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ provas: [] });
  const cid = parseInt(req.query.concurso) || 0;
  const w = cid ? 'WHERE concurso_id=$1' : ''; const p = cid ? [cid] : [];
  const { rows } = await pool.query(`SELECT id,concurso_id,titulo,duracao_min,max_saidas,questao_ids,ativa,inicio_em,tolerancia_min,entrada_fim,tipo,num_questoes,num_alternativas,gabarito,cargos,(pdf_dados IS NOT NULL) AS tem_pdf FROM provas_online ${w} ORDER BY id DESC`, p);
  res.json({ provas: rows.map((r) => { let q = []; try { q = JSON.parse(r.questao_ids || '[]'); } catch {} let g = []; try { g = JSON.parse(r.gabarito || '[]'); } catch {} let cg = []; try { cg = JSON.parse(r.cargos || '[]'); } catch {} return { cargos: cg, id: r.id, concurso_id: r.concurso_id, titulo: r.titulo, duracao_min: r.duracao_min, max_saidas: r.max_saidas, questao_ids: q, num_questoes: (r.tipo === 'pdf' ? r.num_questoes : q.length), ativa: r.ativa, inicio_em: r.inicio_em || '', tolerancia_min: r.tolerancia_min || 0, entrada_fim: r.entrada_fim || '', tipo: r.tipo || 'banco', num_alternativas: r.num_alternativas || 4, gabarito: g, tem_pdf: r.tem_pdf || false }; }) });
});
app.post('/admin/prova', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const b = req.body || {};
  const cid = parseInt(b.concurso_id) || 0;
  const titulo = String(b.titulo || '').trim().slice(0, 160);
  const dur = Math.max(1, parseInt(b.duracao_min) || 60);
  const maxs = Math.max(0, parseInt(b.max_saidas) || 2);
  const qids = Array.isArray(b.questao_ids) ? b.questao_ids.map((x) => parseInt(x)).filter(Boolean) : [];
  const inicio = String(b.inicio_em || '').trim().slice(0, 16) || null;
  const tol = Math.max(0, parseInt(b.tolerancia_min) || 0);
  const entradaFim = String(b.entrada_fim || '').trim().slice(0, 16) || null;
  const tipo = (b.tipo === 'pdf') ? 'pdf' : 'banco';
  const numQ = Math.max(0, Math.min(200, parseInt(b.num_questoes) || 0));
  const numA = Math.max(2, Math.min(6, parseInt(b.num_alternativas) || 4));
  const gabarito = Array.isArray(b.gabarito) ? b.gabarito.map((x) => (x === null || x === '' ? null : parseInt(x))) : [];
  if (!cid) return res.status(400).json({ erro: 'Selecione o concurso.' });
  // Cargos da prova: só aceita os que existem no concurso. Vazio = todos.
  let cargosProva = [];
  {
    const cc = await pool.query('SELECT cargos FROM concursos WHERE id=$1', [cid]);
    let doConc = []; try { doConc = JSON.parse((cc.rows[0] || {}).cargos || '[]'); } catch {}
    const ped = Array.isArray(b.cargos) ? b.cargos.map((x) => String(x || '').trim()).filter(Boolean) : [];
    cargosProva = [...new Set(ped.filter((x) => doConc.includes(x)))];
  }
  if (!titulo) return res.status(400).json({ erro: 'Informe o título da prova.' });
  if (tipo === 'banco' && !qids.length) return res.status(400).json({ erro: 'Selecione ao menos uma questão.' });
  if (tipo === 'pdf' && numQ < 1) return res.status(400).json({ erro: 'Informe o número de questões.' });
  if (b.id) { await pool.query('UPDATE provas_online SET titulo=$1,duracao_min=$2,max_saidas=$3,questao_ids=$4,ativa=$5,inicio_em=$6,tolerancia_min=$7,tipo=$8,num_questoes=$9,num_alternativas=$10,gabarito=$11,cargos=$12,entrada_fim=$13 WHERE id=$14', [titulo, dur, maxs, JSON.stringify(qids), b.ativa !== false, inicio, tol, tipo, numQ, numA, JSON.stringify(gabarito), JSON.stringify(cargosProva), entradaFim, b.id]); return res.json({ ok: true, id: b.id }); }
  const r = await pool.query('INSERT INTO provas_online (concurso_id,titulo,duracao_min,max_saidas,questao_ids,inicio_em,tolerancia_min,tipo,num_questoes,num_alternativas,gabarito,cargos,entrada_fim) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id', [cid, titulo, dur, maxs, JSON.stringify(qids), inicio, tol, tipo, numQ, numA, JSON.stringify(gabarito), JSON.stringify(cargosProva), entradaFim]);
  res.json({ ok: true, id: r.rows[0].id });
});
app.delete('/admin/prova/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  await pool.query('DELETE FROM prova_respostas WHERE prova_id=$1', [req.params.id]);
  await pool.query('DELETE FROM provas_online WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});
app.post('/admin/prova/:id/acessos', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const pid = parseInt(req.params.id);
  const pr = await pool.query('SELECT concurso_id, cargos FROM provas_online WHERE id=$1', [pid]);
  if (!pr.rows.length) return res.status(404).json({ erro: 'Prova não encontrada.' });
  let cargos = []; try { cargos = JSON.parse(pr.rows[0].cargos || '[]'); } catch {}
  // Sem cargos marcados = prova para todos os candidatos do concurso.
  const cands = cargos.length
    ? await pool.query(`SELECT id FROM candidatos WHERE concurso_id=$1
        AND ${normCargoSQL('cargo')} = ANY($2::text[])`, [pr.rows[0].concurso_id, cargos.map(normCargoJS)])
    : await pool.query('SELECT id FROM candidatos WHERE concurso_id=$1', [pr.rows[0].concurso_id]);
  let criados = 0;
  for (const c of cands.rows) {
    const r = await pool.query('INSERT INTO prova_respostas (prova_id,candidato_id,codigo) VALUES ($1,$2,$3) ON CONFLICT (prova_id,candidato_id) DO NOTHING', [pid, c.id, '']);
    if (r.rowCount) criados++;
  }
  // Não achou ninguém? Devolve o que existe na planilha para você comparar.
  let diagnostico = null;
  if (!cands.rows.length && cargos.length) {
    const d = await pool.query(`SELECT COALESCE(cargo,'(em branco)') AS cargo, COUNT(*)::int AS qtd
      FROM candidatos WHERE concurso_id=$1 GROUP BY 1 ORDER BY 2 DESC LIMIT 40`, [pr.rows[0].concurso_id]);
    diagnostico = { cargos_da_prova: cargos, cargos_dos_candidatos: d.rows };
  }
  res.json({ ok: true, criados, total: cands.rows.length, cargos, diagnostico });
});
app.get('/admin/prova/:id/acessos.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ acessos: [] });
  const { rows } = await pool.query(`SELECT k.nome,k.cpf,to_char(k.nascimento,'DD/MM/YYYY') AS nascimento,pr.status,pr.saidas,pr.nota
    FROM prova_respostas pr JOIN candidatos k ON k.id=pr.candidato_id WHERE pr.prova_id=$1 ORDER BY k.nome`, [req.params.id]);
  res.json({ acessos: rows });
});
app.post('/admin/prova/:id/pdf', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const buf = decodeB64((req.body || {}).dataBase64);
  if (!buf) return res.status(400).json({ erro: 'Selecione um arquivo PDF.' });
  const mime = mimeDe(buf);
  if (mime !== 'application/pdf') return res.status(400).json({ erro: 'Envie um arquivo PDF.' });
  if (buf.length > 30 * 1024 * 1024) return res.status(400).json({ erro: 'PDF muito grande (máx. 30 MB).' });
  await pool.query('UPDATE provas_online SET pdf_mime=$1,pdf_dados=$2 WHERE id=$3', [mime, buf, req.params.id]);
  res.json({ ok: true });
});
app.get('/api/prova/pdf', async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const a = await autenticaProva(req.query.cpf, req.query.senha, req.query.prova_id);
  if (!a) return res.status(401).send('Acesso inválido.');
  const { rows } = await pool.query('SELECT pdf_mime,pdf_dados FROM provas_online WHERE id=$1', [a.prova_id]);
  if (!rows.length || !rows[0].pdf_dados) return res.status(404).send('Sem PDF.');
  res.setHeader('Content-Type', rows[0].pdf_mime || 'application/pdf');
  res.setHeader('Content-Disposition', 'inline; filename="prova.pdf"');
  res.send(rows[0].pdf_dados);
});

app.get('/admin/prova/:id/resultados.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({});
  const pr = await pool.query('SELECT titulo,questao_ids,tipo,num_questoes,gabarito FROM provas_online WHERE id=$1', [req.params.id]);
  if (!pr.rows.length) return res.status(404).json({ erro: 'Prova não encontrada.' });
  const P = pr.rows[0];
  let questoes = [];
  if (P.tipo === 'pdf') {
    let gab = []; try { gab = JSON.parse(P.gabarito || '[]'); } catch {}
    const n = P.num_questoes || gab.length;
    for (let i = 0; i < n; i++) questoes.push({ id: i + 1, disciplina: 'Prova (PDF)', correta: gab[i] });
  } else {
    let qids = []; try { qids = JSON.parse(P.questao_ids || '[]'); } catch {}
    const qq = qids.length ? (await pool.query('SELECT id,disciplina,correta FROM questoes WHERE id = ANY($1::int[])', [qids])).rows : [];
    const byId = {}; qq.forEach((q) => byId[q.id] = q);
    questoes = qids.map((i) => byId[i]).filter(Boolean).map((q) => ({ id: q.id, disciplina: q.disciplina || 'Sem disciplina', correta: q.correta }));
  }
  const cr = await pool.query(`SELECT k.nome,k.cpf,k.cargo,pr.status,pr.saidas,pr.nota,pr.respostas FROM prova_respostas pr JOIN candidatos k ON k.id=pr.candidato_id WHERE pr.prova_id=$1 ORDER BY k.nome`, [req.params.id]);
  const candidatos = cr.rows.map((r) => { let resp = {}; try { resp = JSON.parse(r.respostas || '{}'); } catch {} return { nome: r.nome, cpf: r.cpf, cargo: r.cargo, status: r.status, saidas: r.saidas, nota: r.nota, respostas: resp }; });
  res.json({ titulo: pr.rows[0].titulo, questoes, candidatos });
});
app.post('/admin/prova/:id/zerar', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const r = await pool.query("UPDATE prova_respostas SET status='nao_iniciado', respostas='{}', saidas=0, iniciado_em=NULL, finalizado_em=NULL, nota=NULL WHERE prova_id=$1", [req.params.id]);
  res.json({ ok: true, zerados: r.rowCount });
});
app.get('/admin/prova/:id/resultados.html', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const pr = await pool.query('SELECT p.titulo, p.duracao_min, c.orgao, c.titulo AS edital FROM provas_online p LEFT JOIN concursos c ON c.id=p.concurso_id WHERE p.id=$1', [req.params.id]);
  if (!pr.rows.length) return res.status(404).send('Prova não encontrada.');
  const prova = pr.rows[0];
  const { rows } = await pool.query(`SELECT k.nome,k.cpf,k.cargo,pr.status,pr.saidas,pr.nota,pr.finalizado_em
    FROM prova_respostas pr JOIN candidatos k ON k.id=pr.candidato_id WHERE pr.prova_id=$1 ORDER BY pr.nota DESC NULLS LAST, k.nome`, [req.params.id]);
  const e = escapeHtml;
  const rotulo = { nao_iniciado: 'Não iniciou', em_andamento: 'Em andamento', finalizado: 'Finalizado', eliminado: 'Eliminado' };
  const linhas = rows.map((r, i) => `<tr><td>${i + 1}</td><td>${e(r.nome)}</td><td>${e(mascaraCpf(r.cpf))}</td><td>${e(r.cargo || '')}</td><td>${e(rotulo[r.status] || r.status || '')}</td><td style="text-align:center">${r.nota != null ? r.nota : '—'}</td></tr>`).join('');
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Resultados — ${e(prova.titulo || '')}</title>
<style>
 *{box-sizing:border-box;margin:0;padding:0;font-family:Arial,Helvetica,sans-serif}
 body{color:#111;font-size:12px;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}
 @page{size:A4 portrait;margin:12mm}
 .barra-print{background:#0b3a5e;color:#fff;padding:12px 18px;display:flex;justify-content:space-between;align-items:center}
 .barra-print button{background:#fff;color:#0b3a5e;border:none;padding:9px 16px;border-radius:7px;font-weight:700;cursor:pointer;font-size:14px}
 .folha{max-width:780px;margin:0 auto;padding:16px 18px}
 .cab{text-align:center;border-bottom:2px solid #0b3a5e;padding-bottom:8px;margin-bottom:12px}
 .cab .org{font-size:11px;color:#5b7183;text-transform:uppercase;font-weight:700}
 .cab .edital{font-size:14px;color:#0b3a5e;font-weight:700}
 .cab .doc{font-size:13px;font-weight:600;margin-top:2px}
 table{width:100%;border-collapse:collapse;font-size:11px}
 th,td{border:1px solid #b9c4cf;padding:6px 8px;text-align:left}
 th{background:#eef3f6}
 tr{break-inside:avoid}
 @media print{.barra-print{display:none} .folha{max-width:none;margin:0;padding:0}}
</style></head><body>
<div class="barra-print"><span>Resultados da prova online. Use <b>Imprimir → Salvar como PDF</b>.</span><button onclick="window.print()">🖨️ Imprimir / Salvar PDF</button></div>
<div class="folha">
  <div class="cab"><div class="org">${e(prova.orgao || '')}</div><div class="edital">${e(prova.edital || '')}</div><div class="doc">Resultados — ${e(prova.titulo || '')}</div></div>
  <p style="margin-bottom:10px">Total de candidatos: <b>${rows.length}</b> · Ordenado por nota (maior → menor).</p>
  <table><thead><tr><th>#</th><th>Nome</th><th>CPF</th><th>Cargo</th><th>Situação</th><th style="text-align:center">Nota</th></tr></thead><tbody>${linhas || '<tr><td colspan="6">Nenhum acesso/registro.</td></tr>'}</tbody></table>
</div>
</body></html>`;
  res.send(html);
});

// Candidato: ambiente de prova
app.post('/api/prova/login', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const b = req.body || {};
  const lista = await provasDoCandidato(b.cpf, b.senha);
  if (!lista.length) return res.status(401).json({ erro: 'CPF ou data de nascimento inválidos, ou você não tem prova liberada.' });
  // prova_id pode vir do link da Área do Candidato. Se não for uma prova dele,
  // ignoramos em vez de barrar: cai no fluxo normal (escolha ou prova única).
  let pid = parseInt(b.prova_id) || 0;
  if (pid && !lista.some((r) => r.prova_id === pid)) pid = 0;
  // Mais de uma prova e nenhuma escolhida: o candidato precisa dizer qual.
  if (!pid && lista.length > 1) {
    return res.json({ ok: true, escolher: true, provas: lista.map((r) => ({
      prova_id: r.prova_id, titulo: r.titulo, concurso: r.concurso_titulo || '', empresa: r.empresa_nome || '',
      ativa: r.ativa, status: r.status })) });
  }
  const a = pid ? lista.find((r) => r.prova_id === pid) : lista[0];
  if (!a) return res.status(401).json({ erro: 'Prova não encontrada para este CPF.' });
  if (!a.ativa) return res.status(403).json({ erro: 'Esta prova não está disponível no momento.' });
  await refreshTempo(a);
  let qids = []; try { qids = JSON.parse(a.questao_ids || '[]'); } catch {}
  let respostas = {}; try { respostas = JSON.parse(a.respostas || '{}'); } catch {}
  const questoes = (a.tipo === 'pdf') ? [] : await questoesParaProva(qids);
  const jan = janelaEntrada(a);
  const podeIniciar = !!a.iniciado_em || jan.pode;
  res.json({ ok: true, prova_id: a.prova_id, nome: a.nome, titulo: a.titulo, duracao_min: a.duracao_min, max_saidas: a.max_saidas, status: a.status, saidas: a.saidas, nota: a.nota, restante_seg: restanteSeg(a), respostas, questoes, tipo: a.tipo || 'banco', num_questoes: a.num_questoes || 0, num_alternativas: a.num_alternativas || 4, tem_pdf: a.tem_pdf || false, inicio_em: a.inicio_em || '', inicio_fmt: a.inicio_em ? fmtDTBR(a.inicio_em) : '', entrada_fim: a.entrada_fim || '', entrada_fim_fmt: a.entrada_fim ? fmtDTBR(a.entrada_fim) : '', tolerancia_min: a.tolerancia_min || 0, pode_iniciar: podeIniciar, janela_motivo: jan.motivo || '' });
});
app.post('/api/prova/iniciar', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const a = await autenticaProva((req.body || {}).cpf, (req.body || {}).senha, (req.body || {}).prova_id);
  if (!a) return res.status(401).json({ erro: 'Acesso inválido.' });
  if (!a.ativa) return res.status(403).json({ erro: 'Prova indisponível.' });
  await refreshTempo(a);
  if (a.status === 'eliminado') return res.json({ status: 'eliminado' });
  if (a.status === 'finalizado') return res.json({ status: 'finalizado', nota: a.nota });
  if (!a.iniciado_em) {
    const jan = janelaEntrada(a);
    if (!jan.pode) {
      if (jan.motivo === 'antes') return res.status(403).json({ erro: 'A prova ainda não foi liberada. Início previsto: ' + fmtDTBR(a.inicio_em) + '.' });
      return res.status(403).json({ erro: 'O período de entrada foi encerrado. Não é mais possível iniciar esta prova.' });
    }
    await pool.query("UPDATE prova_respostas SET status='em_andamento', iniciado_em=now() WHERE id=$1", [a.id]); a.iniciado_em = new Date(); a.status = 'em_andamento';
  }
  res.json({ ok: true, status: 'em_andamento', restante_seg: restanteSeg(a) });
});
app.post('/api/prova/responder', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const b = req.body || {};
  const a = await autenticaProva(b.cpf, b.senha, b.prova_id);
  if (!a) return res.status(401).json({ erro: 'Acesso inválido.' });
  await refreshTempo(a);
  if (a.status !== 'em_andamento') return res.status(403).json({ erro: 'Prova não está em andamento.', status: a.status });
  let respostas = {}; try { respostas = JSON.parse(a.respostas || '{}'); } catch {}
  respostas[parseInt(b.qid)] = parseInt(b.alt);
  await pool.query('UPDATE prova_respostas SET respostas=$1 WHERE id=$2', [JSON.stringify(respostas), a.id]);
  res.json({ ok: true });
});
app.post('/api/prova/saida', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const a = await autenticaProva((req.body || {}).cpf, (req.body || {}).senha, (req.body || {}).prova_id);
  if (!a) return res.status(401).json({ erro: 'Acesso inválido.' });
  await refreshTempo(a);
  if (a.status !== 'em_andamento') return res.json({ status: a.status, saidas: a.saidas });
  const novas = a.saidas + 1;
  if (novas > a.max_saidas) { await pool.query("UPDATE prova_respostas SET saidas=$1, status='eliminado', finalizado_em=now() WHERE id=$2", [novas, a.id]); return res.json({ status: 'eliminado', saidas: novas }); }
  await pool.query('UPDATE prova_respostas SET saidas=$1 WHERE id=$2', [novas, a.id]);
  res.json({ status: 'em_andamento', saidas: novas, max_saidas: a.max_saidas });
});
app.post('/api/prova/finalizar', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const a = await autenticaProva((req.body || {}).cpf, (req.body || {}).senha, (req.body || {}).prova_id);
  if (!a) return res.status(401).json({ erro: 'Acesso inválido.' });
  let qids = []; try { qids = JSON.parse(a.questao_ids || '[]'); } catch {}
  if (a.status === 'eliminado') return res.json({ status: 'eliminado' });
  let nota = a.nota;
  if (a.status !== 'finalizado') nota = await finalizarProva(a);
  let respostas = {}; try { respostas = JSON.parse(a.respostas || '{}'); } catch {}
  res.json({ status: 'finalizado', nota, total: qids.length, respostas });
});

app.get('/boleto/:protocolo', async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const { rows } = await pool.query('SELECT * FROM candidatos WHERE protocolo=$1', [req.params.protocolo]);
  if (!rows.length) return res.status(404).send('Boleto não encontrado.');
  const c = rows[0];
  const concurso = await lerConcursoPorChave(String(c.concurso_id));
  const e = escapeHtml;
  const cfg = await lerConfigBB(c.concurso_id).catch(() => null);
  const valor = (Number(concurso && concurso.taxa_valor || 0)).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  let qrSvg = '';
  if (c.bb_qrcode_pix) { try { qrSvg = await QRCode.toString(String(c.bb_qrcode_pix), { type: 'svg', margin: 1, width: 190 }); } catch {} }
  const pago = c.status === 'pago';
  const html = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Boleto — ${e(c.protocolo)}</title>
<style>
 *{box-sizing:border-box;margin:0;padding:0;font-family:Arial,Helvetica,sans-serif}
 body{background:#eef2f6;color:#16242f;padding:20px}
 .b{max-width:640px;margin:0 auto;background:#fff;border:1px solid #dbe4ec;border-radius:14px;padding:22px}
 h1{font-size:1.15rem;color:#0b3a5e;margin-bottom:2px}
 .sub{color:#5b7183;font-size:.9rem;margin-bottom:14px}
 .pago{background:#e7f6ee;color:#0f6b41;padding:10px 12px;border-radius:8px;font-weight:700;margin-bottom:14px}
 .row{display:flex;justify-content:space-between;gap:10px;border-bottom:1px solid #eef2f6;padding:8px 0;font-size:.92rem}
 .row b{color:#0b3a5e}
 .ld{margin:16px 0;padding:12px;border:1.5px dashed #0b3a5e;border-radius:10px;text-align:center}
 .ld .num{font-size:1.05rem;font-weight:800;letter-spacing:1px;word-break:break-all}
 button{background:#0b3a5e;color:#fff;border:none;border-radius:9px;padding:11px 16px;font-weight:700;cursor:pointer;margin-top:8px}
 .pix{text-align:center;margin-top:16px;border-top:1px solid #eef2f6;padding-top:16px}
 .pix svg{width:190px;height:190px}
 .hint{font-size:.82rem;color:#5b7183;margin-top:6px}
</style></head><body>
<div class="b">
  <h1>${e((cfg && cfg.bb_beneficiario_nome) || (concurso && concurso.orgao) || 'Boleto de inscrição')}</h1>
  <div class="sub">${e(concurso && concurso.titulo || '')}</div>
  ${pago ? '<div class="pago">✓ Pagamento confirmado. Não é necessário pagar novamente.</div>' : ''}
  <div class="row"><span>Pagador</span><b>${e(c.nome)}</b></div>
  <div class="row"><span>CPF</span><b>${e(mascaraCpf(c.cpf))}</b></div>
  <div class="row"><span>Inscrição</span><b>${e(c.protocolo)}</b></div>
  <div class="row"><span>Valor</span><b>${e(valor)}</b></div>
  <div class="row"><span>Banco</span><b>Banco do Brasil (001)</b></div>
  ${c.bb_linha_digitavel ? `<div class="ld"><div class="hint">Linha digitável (copie para pagar no seu banco)</div><div class="num" id="ld">${e(c.bb_linha_digitavel)}</div><button onclick="copiar()">Copiar linha digitável</button></div>` : '<div class="ld">Boleto em processamento. Recarregue em instantes.</div>'}
  ${qrSvg ? `<div class="pix"><div class="hint" style="margin-bottom:8px">Ou pague com Pix (aponte a câmera):</div>${qrSvg}</div>` : ''}
</div>
<script>function copiar(){var t=document.getElementById('ld').textContent.replace(/\\D/g,'');navigator.clipboard.writeText(t).then(function(){alert('Linha digitável copiada!');});}</script>
</body></html>`;
  res.send(html);
});


// =================== CORREÇÃO DE REDAÇÕES ===================
// Regras: cada texto tem 2 correções independentes (um professor não vê a nota do outro).
// Se |nota1 - nota2| > discrepancia, abre-se a 3ª correção (atribuída automaticamente).
// Nota final: média das duas; com 3ª correção, média da 3ª com a nota mais próxima dela
// (empate: a maior das médias possíveis). Nota zero com motivo zera o total.
const RED_MOTIVOS_PADRAO = [
  'Fuga ao tema (não atendimento ao tema proposto)',
  'Ausência de texto (em branco)',
  'Texto ilegível',
  'Texto abaixo do número mínimo de linhas',
  'Identificação em local indevido',
  'Texto grafado por outro meio que não o determinado',
];
const red2 = (n) => Math.round(Number(n) * 100) / 100;
function redParseBanca(r) {
  const j = (t, d) => { try { const v = JSON.parse(t || ''); return Array.isArray(v) ? v : d; } catch { return d; } };
  return { id: r.id, empresa_id: r.empresa_id, titulo: r.titulo, nota_max: Number(r.nota_max), discrepancia: Number(r.discrepancia),
    topicos: j(r.topicos, []), motivos_zero: j(r.motivos_zero, RED_MOTIVOS_PADRAO), professores: j(r.professores, []).map(Number),
    encerrada: !!r.encerrada, pausada: !!r.pausada, terceira_liberada: !!r.terceira_liberada, duplas: j(r.duplas, []) };
}
async function redBanca(id) {
  const { rows } = await pool.query('SELECT * FROM red_bancas WHERE id=$1', [parseInt(id) || 0]);
  return rows.length ? redParseBanca(rows[0]) : null;
}
// Situação/nota final de um texto a partir das correções feitas.
function redFinal(corrs, disc) {
  const f = (o) => corrs.find((c) => c.ordem === o && c.status === 'feita');
  const c1 = f(1), c2 = f(2), c3 = f(3);
  if (!c1 || !c2) return { situacao: 'em_correcao', final: null, precisa3: false };
  const t1 = Number(c1.total), t2 = Number(c2.total);
  if (Math.abs(t1 - t2) <= disc + 1e-9) return { situacao: 'concluida', final: red2((t1 + t2) / 2), precisa3: false };
  if (!c3) return { situacao: 'aguardando_3a', final: null, precisa3: true };
  const t3 = Number(c3.total);
  const d1 = Math.abs(t3 - t1), d2 = Math.abs(t3 - t2);
  const viz = d1 < d2 ? t1 : (d2 < d1 ? t2 : Math.max(t1, t2));
  return { situacao: 'concluida', final: red2((t3 + viz) / 2), precisa3: true };
}
// Carga pendente de cada professor na banca (para distribuir de forma equilibrada).
async function redCargas(bancaId, profIds) {
  const { rows } = await pool.query(`SELECT professor_id, COUNT(*)::int n FROM red_correcoes
    WHERE banca_id=$1 GROUP BY professor_id`, [bancaId]);
  const carga = {}; profIds.forEach((p) => { carga[p] = 0; });
  rows.forEach((r) => { if (r.professor_id in carga) carga[r.professor_id] = r.n; });
  return carga;
}
function redMenosCarregado(carga, excluir) {
  const cands = Object.keys(carga).map(Number).filter((p) => !excluir.includes(p));
  if (!cands.length) return null;
  const min = Math.min(...cands.map((p) => carga[p]));
  const empatados = cands.filter((p) => carga[p] === min);
  return empatados[Math.floor(Math.random() * empatados.length)];
}
// Depois de salvar uma correção: abre/atribui ou desfaz a 3ª correção conforme a discrepância.
async function redVerificar3a(texto_id, banca) {
  const { rows } = await pool.query('SELECT * FROM red_correcoes WHERE texto_id=$1', [texto_id]);
  const r = redFinal(rows, banca.discrepancia);
  const c3 = rows.find((c) => c.ordem === 3);
  if (r.precisa3 && !c3) {
    // Com supervisor(es) ativo(s) na empresa, a 3ª correção vai para o supervisor com menos 3ªs nesta correção
    // (nunca para quem fez a 1ª ou a 2ª). Se nenhum puder, fica sem professor e o supervisor decide no painel dele.
    const excl = rows.filter((c) => c.ordem !== 3).map((c) => c.professor_id);
    const sup = await pool.query(`SELECT p.id, (SELECT COUNT(*)::int FROM red_correcoes c WHERE c.banca_id=$2 AND c.ordem=3 AND c.professor_id=p.id) n
      FROM professores p WHERE p.supervisor=TRUE AND p.ativo=TRUE AND p.empresa_id IS NOT DISTINCT FROM $1`, [banca.empresa_id, banca.id]);
    let prof = null;
    if (sup.rows.length) {
      const carga = {}; sup.rows.forEach((x) => { carga[x.id] = x.n; });
      prof = redMenosCarregado(carga, excl);
    } else {
      const carga = await redCargas(banca.id, banca.professores);
      prof = redMenosCarregado(carga, excl);
    }
    await pool.query('INSERT INTO red_correcoes (texto_id,banca_id,professor_id,ordem) VALUES ($1,$2,$3,3) ON CONFLICT (texto_id,ordem) DO NOTHING',
      [texto_id, banca.id, prof]);
  } else if (!r.precisa3 && c3 && c3.status === 'pendente') {
    await pool.query('DELETE FROM red_correcoes WHERE id=$1', [c3.id]);
  }
}
function redValidarNotas(banca, notas, zeroMotivo) {
  if (zeroMotivo) {
    if (!banca.motivos_zero.includes(zeroMotivo)) return { erro: 'Motivo de nota zero inválido.' };
    return { notas: {}, total: 0, zero: zeroMotivo };
  }
  const out = {}; let total = 0;
  for (let i = 0; i < banca.topicos.length; i++) {
    const t = banca.topicos[i];
    const bruto = notas ? notas[i] : undefined;
    if (bruto === undefined || bruto === null || String(bruto).trim() === '') return { erro: 'Preencha a nota do tópico "' + t.nome + '".' };
    const v = Number(String(bruto).replace(',', '.'));
    if (!Number.isFinite(v) || v < 0 || v > Number(t.max) + 1e-9) return { erro: 'A nota de "' + t.nome + '" deve estar entre 0 e ' + t.max + '.' };
    if (Math.abs(v * 2 - Math.round(v * 2)) > 1e-9 && Math.abs(v - Number(t.max)) > 1e-9) return { erro: 'A nota de "' + t.nome + '" deve ser de meio em meio ponto (0; 0,5; 1,0...).' };
    out[i] = red2(v); total += v;
  }
  return { notas: out, total: red2(total), zero: null };
}

// ---- Admin
app.get('/admin/redacao/bancas.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ bancas: [] });
  const emp = parseInt(req.query.empresa) || 0;
  const { rows } = await pool.query(`SELECT b.*, (SELECT COUNT(*)::int FROM red_textos t WHERE t.banca_id=b.id) AS textos
    FROM red_bancas b ${emp ? 'WHERE b.empresa_id=$1' : ''} ORDER BY b.id DESC`, emp ? [emp] : []);
  res.json({ bancas: rows.map((r) => ({ ...redParseBanca(r), textos: r.textos })) });
});
async function redHBanca(req, res) {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const b = req.body || {};
  if (req._sup) b.id = req._sup.banca_id;   // supervisor só altera a correção dele; criar e excluir ficam com o administrador
  const titulo = String(b.titulo || '').trim().slice(0, 160);
  if (!titulo) return res.status(400).json({ erro: 'Informe o nome da correção.' });
  const notaMax = Number(String(b.nota_max == null ? 10 : b.nota_max).replace(',', '.'));
  const disc = Number(String(b.discrepancia == null ? 2 : b.discrepancia).replace(',', '.'));
  if (!(notaMax > 0)) return res.status(400).json({ erro: 'Nota máxima inválida.' });
  if (!(disc >= 0)) return res.status(400).json({ erro: 'Diferença para 3ª correção inválida.' });
  const topicos = (Array.isArray(b.topicos) ? b.topicos : []).map((t) => ({
    nome: String(t && t.nome || '').trim().slice(0, 200), max: red2(Number(String(t && t.max || '').replace(',', '.'))),
  })).filter((t) => t.nome);
  // A correção pode ser criada sem tópicos (a supervisão cadastra depois); só não pode ser distribuída assim.
  if (!topicos.length && req._sup) return res.status(400).json({ erro: 'Cadastre ao menos um tópico.' });
  if (topicos.some((t) => !(t.max > 0))) return res.status(400).json({ erro: 'Cada tópico precisa de uma pontuação máxima maior que zero.' });
  const soma = red2(topicos.reduce((a, t) => a + t.max, 0));
  if (topicos.length && Math.abs(soma - notaMax) > 1e-9) return res.status(400).json({ erro: 'A soma dos tópicos (' + soma + ') precisa ser igual à nota máxima (' + red2(notaMax) + ').' });
  const motivos = (Array.isArray(b.motivos_zero) && b.motivos_zero.length ? b.motivos_zero : RED_MOTIVOS_PADRAO)
    .map((m) => String(m || '').trim().slice(0, 200)).filter(Boolean);
  const emp = parseInt(b.empresa_id) || null;
  if (b.id) {
    const atual = await redBanca(b.id);
    if (!atual) return res.status(404).json({ erro: 'Correção não encontrada.' });
    const feitas = (await pool.query("SELECT COUNT(*)::int n FROM red_correcoes WHERE banca_id=$1 AND status='feita'", [atual.id])).rows[0].n;
    const mudouTopicos = JSON.stringify(atual.topicos) !== JSON.stringify(topicos);
    // Com correções feitas, só é permitido renomear tópicos (mesma quantidade, mesma ordem de pontuação máxima).
    const soNomes = atual.topicos.length === topicos.length && atual.topicos.every((t, i) => Number(t.max) === Number(topicos[i].max));
    if (feitas && mudouTopicos && !soNomes) return res.status(400).json({ erro: 'Já existem ' + feitas + ' correção(ões) feitas. Agora só dá para mudar o nome dos tópicos, não a ordem, a quantidade ou a pontuação.' });
    await pool.query('UPDATE red_bancas SET titulo=$1,nota_max=$2,discrepancia=$3,topicos=$4,motivos_zero=$5 WHERE id=$6',
      [titulo, notaMax, disc, JSON.stringify(topicos), JSON.stringify(motivos), atual.id]);
    return res.json({ ok: true, id: atual.id });
  }
  const r = await pool.query('INSERT INTO red_bancas (empresa_id,titulo,nota_max,discrepancia,topicos,motivos_zero) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [emp, titulo, notaMax, disc, JSON.stringify(topicos), JSON.stringify(motivos)]);
  res.json({ ok: true, id: r.rows[0].id });
}
app.post('/admin/redacao/banca', exigirSenha, redHBanca);
// Separar uma correção em duas: move as redações cujo código (inscrição) contém um trecho para outra correção.
// Ex.: na 1ª série, "EMI" separa o Integrado (EMIADM, EMIDS, EMIMA) e a Música (EMIMUS) do Regular (EMRD, EMNOT).
app.post('/admin/redacao/banca/:id/mover', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const origem = await redBanca(req.params.id);
  const b = req.body || {};
  const destino = await redBanca(b.destino_id);
  if (!origem || !destino) return res.status(404).json({ erro: 'Correção não encontrada.' });
  if (origem.id === destino.id) return res.status(400).json({ erro: 'Escolha uma correção de destino diferente.' });
  const trecho = String(b.contem || '').trim().toUpperCase();
  if (trecho.length < 2) return res.status(400).json({ erro: 'Informe o trecho do código (ex.: EMI).' });
  const { rows } = await pool.query(`SELECT t.id, t.codigo,
      (SELECT COUNT(*)::int FROM red_correcoes c WHERE c.texto_id=t.id) AS corr,
      (SELECT COUNT(*)::int FROM red_correcoes c WHERE c.texto_id=t.id AND c.status='feita') AS feitas
    FROM red_textos t WHERE t.banca_id=$1 AND upper(t.codigo) LIKE '%' || $2 || '%' ORDER BY t.seq`, [origem.id, trecho]);
  const dup = rows.length ? (await pool.query('SELECT codigo FROM red_textos WHERE banca_id=$1 AND codigo = ANY($2::text[])', [destino.id, rows.map((r) => r.codigo)])).rows.map((r) => r.codigo) : [];
  const feitas = rows.reduce((a, r) => a + r.feitas, 0), distrib = rows.filter((r) => r.corr).length;
  const resumo = { encontradas: rows.length, ja_no_destino: dup.length, distribuidas: distrib, corrigidas: feitas, exemplos: rows.slice(0, 5).map((r) => r.codigo) };
  if (!b.confirmar) return res.json({ ok: true, previa: true, ...resumo });
  if (feitas) return res.status(400).json({ erro: 'Há ' + feitas + ' correção(ões) já feitas nessas redações. Não dá para mover.', ...resumo });
  if (!rows.length) return res.status(400).json({ erro: 'Nenhuma redação com "' + trecho + '" no código.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const ids = rows.filter((r) => !dup.includes(r.codigo)).map((r) => r.id);
    const repetidas = rows.filter((r) => dup.includes(r.codigo)).map((r) => r.id);
    // distribuições ainda não corrigidas são desfeitas: na correção nova, a supervisão distribui de novo
    await client.query('DELETE FROM red_correcoes WHERE texto_id = ANY($1::int[])', [rows.map((r) => r.id)]);
    if (repetidas.length) await client.query('DELETE FROM red_textos WHERE id = ANY($1::int[])', [repetidas]);
    if (ids.length) {
      await client.query(`UPDATE red_textos t SET banca_id=$1, seq=x.novo FROM (
          SELECT id, (SELECT COALESCE(MAX(seq),0) FROM red_textos WHERE banca_id=$1) + ROW_NUMBER() OVER (ORDER BY seq) AS novo
          FROM red_textos WHERE id = ANY($2::int[])) x WHERE t.id=x.id`, [destino.id, ids]);
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {}); console.error('mover', e);
    return res.status(500).json({ erro: 'Erro ao mover. Nada foi alterado.' });
  } finally { client.release(); }
  res.json({ ok: true, movidas: rows.length - dup.length, repetidas_removidas: dup.length, distribuicoes_desfeitas: distrib });
});
app.delete('/admin/redacao/banca/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const id = parseInt(req.params.id);
  await pool.query('DELETE FROM red_correcoes WHERE banca_id=$1', [id]);
  await pool.query('DELETE FROM red_textos WHERE banca_id=$1', [id]);
  await pool.query('DELETE FROM red_bancas WHERE id=$1', [id]);
  res.json({ ok: true });
});
// Envio de uma imagem de redação. O código vem do nome do arquivo (nº de inscrição; "_" vira "/").
app.post('/admin/redacao/banca/:id/texto', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const banca = await redBanca(req.params.id);
  if (!banca) return res.status(404).json({ erro: 'Correção não encontrada.' });
  const b = req.body || {};
  const codigo = String(b.codigo || '').trim().replace(/\.(jpe?g|png)$/i, '').replace(/_/g, '/').slice(0, 80);
  if (!codigo) return res.status(400).json({ erro: 'Arquivo sem nome (o nome deve ser o nº de inscrição).' });
  let d = String(b.dataBase64 || ''); const v = d.indexOf(','); if (v > -1) d = d.slice(v + 1);
  let buf; try { buf = Buffer.from(d, 'base64'); } catch { buf = null; }
  if (!buf || !buf.length) return res.status(400).json({ erro: 'Arquivo vazio.' });
  if (buf.length > 4 * 1024 * 1024) return res.status(400).json({ erro: 'Imagem acima de 4 MB.' });
  const mime = mimeDe(buf);
  if (mime !== 'image/jpeg' && mime !== 'image/png') return res.status(400).json({ erro: 'Envie imagens JPG ou PNG.' });
  const ex = await pool.query('SELECT id FROM red_textos WHERE banca_id=$1 AND codigo=$2', [banca.id, codigo]);
  if (ex.rows.length) {
    await pool.query('UPDATE red_textos SET imagem=$1,mime=$2,tamanho=$3 WHERE id=$4', [buf, mime, buf.length, ex.rows[0].id]);
    return res.json({ ok: true, substituido: true });
  }
  await pool.query(`INSERT INTO red_textos (banca_id,codigo,seq,mime,imagem,tamanho)
    VALUES ($1,$2,(SELECT COALESCE(MAX(seq),0)+1 FROM red_textos WHERE banca_id=$1),$3,$4,$5)`, [banca.id, codigo, mime, buf, buf.length]);
  res.json({ ok: true });
});
app.get('/admin/redacao/texto/:id/imagem', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const { rows } = await pool.query('SELECT mime,imagem FROM red_textos WHERE id=$1', [req.params.id]);
  if (!rows.length) return res.status(404).send('Não encontrado.');
  res.setHeader('Content-Type', rows[0].mime || 'image/jpeg'); res.send(rows[0].imagem);
});
async function redResumo(banca) {
  const tx = await pool.query('SELECT id FROM red_textos WHERE banca_id=$1', [banca.id]);
  const cs = await pool.query('SELECT texto_id,professor_id,ordem,status,total FROM red_correcoes WHERE banca_id=$1', [banca.id]);
  const porTexto = {}; cs.rows.forEach((c) => { (porTexto[c.texto_id] = porTexto[c.texto_id] || []).push(c); });
  let concluidas = 0, aguard3 = 0, semDistrib = 0;
  tx.rows.forEach((t) => {
    const l = porTexto[t.id] || [];
    if (!l.some((c) => c.ordem === 1) || !l.some((c) => c.ordem === 2)) semDistrib++;
    const r = redFinal(l, banca.discrepancia);
    if (r.situacao === 'concluida') concluidas++;
    if (l.some((c) => c.ordem === 3)) aguard3 += (r.situacao === 'concluida' ? 0 : 1);
  });
  const profs = (await pool.query('SELECT id,nome,email,ativo FROM professores WHERE empresa_id=$1 OR id = ANY($2::int[]) ORDER BY nome',
    [banca.empresa_id, banca.professores])).rows;
  const por = profs.map((p) => {
    const m = cs.rows.filter((c) => c.professor_id === p.id);
    return { id: p.id, nome: p.nome, email: p.email, ativo: p.ativo, na_banca: banca.professores.includes(p.id),
      total: m.length, feitas: m.filter((c) => c.status === 'feita').length, pendentes: m.filter((c) => c.status !== 'feita').length,
      terceiras: m.filter((c) => c.ordem === 3).length };
  });
  const semProf = cs.rows.filter((c) => !c.professor_id).length;
  return { banca, textos: tx.rows.length, concluidas, aguardando_3a: aguard3, sem_distribuir: semDistrib, sem_professor: semProf,
    correcoes_feitas: cs.rows.filter((c) => c.status === 'feita').length, correcoes_total: cs.rows.length, professores: por };
}
app.get('/admin/redacao/banca/:id/resumo.json', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const banca = await redBanca(req.params.id);
  if (!banca) return res.status(404).json({ erro: 'Correção não encontrada.' });
  res.json(await redResumo(banca));
});
// Distribuição: cada texto ganha 1ª e 2ª correção com professores diferentes, sempre o menos carregado.
async function redHDistribuir(req, res) {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const banca = await redBanca(req.params.id);
  if (!banca) return res.status(404).json({ erro: 'Correção não encontrada.' });
  const ids = [...new Set((Array.isArray((req.body || {}).professor_ids) ? req.body.professor_ids : []).map((x) => parseInt(x)).filter(Boolean))];
  if (!banca.topicos.length) return res.status(400).json({ erro: 'Cadastre os tópicos de avaliação antes de distribuir.' });
  if (ids.length < 2) return res.status(400).json({ erro: 'Marque pelo menos 2 professores (cada redação é corrigida por dois).' });
  const ok = await pool.query('SELECT id FROM professores WHERE id = ANY($1::int[]) AND ativo=TRUE' + (req._sup ? ' AND empresa_id IS NOT DISTINCT FROM $2' : ''), req._sup ? [ids, banca.empresa_id] : [ids]);
  if (ok.rows.length !== ids.length) return res.status(400).json({ erro: 'Algum professor marcado está inativo ou não existe.' });
  // Modo "duplas fixas": cada redação vai para uma dupla predeterminada (os dois fazem a 1ª e a 2ª correção).
  let duplas = null;
  if ((req.body || {}).modo === 'duplas') {
    duplas = (Array.isArray(req.body.duplas) ? req.body.duplas : []).map((d) => (Array.isArray(d) ? d.map((x) => parseInt(x)) : []));
    const usados = new Set();
    for (const d of duplas) {
      if (d.length !== 2 || !d[0] || !d[1] || d[0] === d[1]) return res.status(400).json({ erro: 'Cada dupla precisa de dois professores diferentes.' });
      for (const x of d) {
        if (!ids.includes(x)) return res.status(400).json({ erro: 'Há professor nas duplas que não está marcado.' });
        if (usados.has(x)) return res.status(400).json({ erro: 'Um professor aparece em mais de uma dupla.' });
        usados.add(x);
      }
    }
    if (!duplas.length) return res.status(400).json({ erro: 'Monte pelo menos uma dupla.' });
    if (usados.size !== ids.length) return res.status(400).json({ erro: 'Todos os professores marcados precisam estar em uma dupla (número par de professores).' });
  }
  await pool.query('UPDATE red_bancas SET professores=$1' + (duplas ? ', duplas=$3' : '') + ' WHERE id=$2',
    duplas ? [JSON.stringify(ids), banca.id, JSON.stringify(duplas)] : [JSON.stringify(ids), banca.id]);
  banca.professores = ids;
  const tx = await pool.query('SELECT id FROM red_textos WHERE banca_id=$1 ORDER BY random()', [banca.id]);
  const cs = await pool.query('SELECT texto_id,professor_id,ordem FROM red_correcoes WHERE banca_id=$1', [banca.id]);
  const carga = await redCargas(banca.id, ids);
  const client = await pool.connect(); let novas = 0;
  try {
    await client.query('BEGIN');
    if (duplas) {
      // carga de cada dupla = redações que já estão com ela; a redação nova vai para a dupla com menos.
      const porTexto = {}; cs.rows.forEach((c) => { (porTexto[c.texto_id] = porTexto[c.texto_id] || []).push(c); });
      const cargaD = duplas.map((d) => Object.values(porTexto).filter((l) => d.every((x) => l.some((c) => c.professor_id === x && c.ordem < 3))).length);
      const prim = {}; cs.rows.forEach((c) => { if (c.ordem === 1) prim[c.professor_id] = (prim[c.professor_id] || 0) + 1; });
      for (const t of tx.rows) {
        if ((porTexto[t.id] || []).some((c) => c.ordem === 1 || c.ordem === 2)) continue;
        const min = Math.min(...cargaD);
        const cands = cargaD.map((n, k) => k).filter((k) => cargaD[k] === min);
        const k = cands[Math.floor(Math.random() * cands.length)];
        let [a, b] = duplas[k];
        if ((prim[a] || 0) > (prim[b] || 0)) [a, b] = [b, a];
        await client.query('INSERT INTO red_correcoes (texto_id,banca_id,professor_id,ordem) VALUES ($1,$2,$3,1),($1,$2,$4,2)', [t.id, banca.id, a, b]);
        cs.rows.push({ texto_id: t.id, professor_id: a, ordem: 1 }, { texto_id: t.id, professor_id: b, ordem: 2 });
        prim[a] = (prim[a] || 0) + 1; cargaD[k]++; carga[a]++; carga[b]++; novas += 2;
      }
    }
    for (const t of tx.rows) {
      const ja = cs.rows.filter((c) => c.texto_id === t.id);
      for (const ordem of [1, 2]) {
        if (ja.some((c) => c.ordem === ordem)) continue;
        const prof = redMenosCarregado(carga, ja.map((c) => c.professor_id));
        if (!prof) continue;
        await client.query('INSERT INTO red_correcoes (texto_id,banca_id,professor_id,ordem) VALUES ($1,$2,$3,$4)', [t.id, banca.id, prof, ordem]);
        ja.push({ texto_id: t.id, professor_id: prof, ordem }); carga[prof]++; novas++;
      }
    }
    // correções sem professor (3ª sem professor disponível, ou professor excluído) ganham um professor agora
    // (com supervisor ativo, as 3ªs correções sem professor ficam para o supervisor decidir)
    const temSup = (await client.query('SELECT 1 FROM professores WHERE supervisor=TRUE AND ativo=TRUE AND empresa_id IS NOT DISTINCT FROM $1 LIMIT 1', [banca.empresa_id])).rows.length > 0;
    const orf = await client.query('SELECT c.id,c.texto_id FROM red_correcoes c WHERE c.banca_id=$1 AND c.professor_id IS NULL AND c.status=$2' + (temSup ? ' AND c.ordem<>3' : ''), [banca.id, 'pendente']);
    for (const o of orf.rows) {
      const excl = cs.rows.filter((c) => c.texto_id === o.texto_id).map((c) => c.professor_id);
      const prof = redMenosCarregado(carga, excl);
      if (prof) { await client.query('UPDATE red_correcoes SET professor_id=$1 WHERE id=$2', [prof, o.id]); carga[prof]++; novas++; }
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {}); console.error('distribuir', e);
    return res.status(500).json({ erro: 'Erro ao distribuir. Nada foi alterado.' });
  } finally { client.release(); }
  res.json({ ok: true, atribuídas: novas, novas });
}
app.post('/admin/redacao/banca/:id/distribuir', exigirSenha, redHDistribuir);
// Desfazer a distribuição: tira o corretor de todas as redações em que NINGUÉM corrigiu ainda,
// para distribuir de novo (ex.: trocar sorteio por duplas fixas). Redações com alguma correção feita ficam como estão.
async function redHDesfazer(req, res) {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const banca = await redBanca(req.params.id);
  if (!banca) return res.status(404).json({ erro: 'Correção não encontrada.' });
  const r = await pool.query(`DELETE FROM red_correcoes c WHERE c.banca_id=$1
      AND NOT EXISTS (SELECT 1 FROM red_correcoes f WHERE f.texto_id=c.texto_id AND f.status='feita')`, [banca.id]);
  const mantidas = (await pool.query(`SELECT COUNT(DISTINCT texto_id)::int n FROM red_correcoes WHERE banca_id=$1`, [banca.id])).rows[0].n;
  res.json({ ok: true, removidas: r.rowCount, redacoes_mantidas: mantidas });
}
app.post('/admin/redacao/banca/:id/desfazer', exigirSenha, redHDesfazer);
// Lista de redações da correção, com quem corrige cada uma (para conferência e ajuste manual).
async function redHTextos(req, res) {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const banca = await redBanca(req.params.id);
  if (!banca) return res.status(404).json({ erro: 'Correção não encontrada.' });
  const tx = await pool.query('SELECT id,codigo,seq FROM red_textos WHERE banca_id=$1 ORDER BY ' + (req._sup ? 'seq' : 'codigo'), [banca.id]);
  const cs = await pool.query(`SELECT c.id,c.texto_id,c.professor_id,c.ordem,c.status,c.total,c.zero_motivo,p.nome AS prof
    FROM red_correcoes c LEFT JOIN professores p ON p.id=c.professor_id WHERE c.banca_id=$1 ORDER BY c.ordem`, [banca.id]);
  res.json({ textos: tx.rows.map((t) => {
    const l = cs.rows.filter((c) => c.texto_id === t.id);
    const r = redFinal(l, banca.discrepancia);
    return { id: t.id, codigo: req._sup ? undefined : t.codigo, seq: t.seq, situacao: r.situacao, final: r.final,
      correcoes: l.map((c) => ({ id: c.id, ordem: c.ordem, professor_id: c.professor_id, prof: c.prof, status: c.status,
        total: c.total == null ? null : Number(c.total), zero_motivo: c.zero_motivo })) };
  }) });
}
app.get('/admin/redacao/banca/:id/textos.json', exigirSenha, redHTextos);
// Ajuste manual de uma correção específica: troca o professor (só se ainda estiver pendente).
async function redHTrocarProf(req, res) {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const para = parseInt((req.body || {}).professor_id) || 0;
  const { rows } = await pool.query('SELECT * FROM red_correcoes WHERE id=$1', [parseInt(req.params.id) || 0]);
  if (!rows.length) return res.status(404).json({ erro: 'Correção não encontrada.' });
  const c = rows[0];
  if (req._sup && c.banca_id !== req._sup.banca_id) return res.status(404).json({ erro: 'Correção não encontrada.' });
  if (c.status === 'feita') return res.status(400).json({ erro: 'Esta correção já foi feita e não pode mudar de professor.' });
  const pe = await pool.query('SELECT id FROM professores WHERE id=$1 AND ativo=TRUE' + (req._sup ? ' AND empresa_id IS NOT DISTINCT FROM $2' : ''), req._sup ? [para, req._sup.empresa_id] : [para]);
  if (!pe.rows.length) return res.status(400).json({ erro: 'Escolha um professor ativo.' });
  const outro = await pool.query('SELECT 1 FROM red_correcoes WHERE texto_id=$1 AND professor_id=$2 AND id<>$3', [c.texto_id, para, c.id]);
  if (outro.rows.length) return res.status(400).json({ erro: 'Este professor já corrige esta mesma redação. Cada correção precisa ser de um professor diferente.' });
  await pool.query('UPDATE red_correcoes SET professor_id=$1 WHERE id=$2', [para, c.id]);
  const banca = await redBanca(c.banca_id);
  if (banca && !banca.professores.includes(para)) {
    banca.professores.push(para);
    await pool.query('UPDATE red_bancas SET professores=$1 WHERE id=$2', [JSON.stringify(banca.professores), banca.id]);
  }
  res.json({ ok: true });
}
app.post('/admin/redacao/correcao/:id/professor', exigirSenha, redHTrocarProf);
// Remanejar: passa correções PENDENTES de um professor para outro (nunca para quem já corrige o mesmo texto).
async function redHRemanejar(req, res) {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const banca = await redBanca(req.params.id);
  if (!banca) return res.status(404).json({ erro: 'Correção não encontrada.' });
  const b = req.body || {}; const de = parseInt(b.de), para = parseInt(b.para);
  const qtd = Math.max(0, parseInt(b.quantidade) || 0);
  if (!de || !para || de === para) return res.status(400).json({ erro: 'Escolha dois professores diferentes.' });
  if (!qtd) return res.status(400).json({ erro: 'Informe a quantidade.' });
  const pe = await pool.query('SELECT id FROM professores WHERE id=$1 AND ativo=TRUE' + (req._sup ? ' AND empresa_id IS NOT DISTINCT FROM $2' : ''), req._sup ? [para, banca.empresa_id] : [para]);
  if (!pe.rows.length) return res.status(400).json({ erro: 'O professor de destino está inativo.' });
  const cand = await pool.query(`SELECT c.id FROM red_correcoes c WHERE c.banca_id=$1 AND c.professor_id=$2 AND c.status='pendente'
    AND NOT EXISTS (SELECT 1 FROM red_correcoes o WHERE o.texto_id=c.texto_id AND o.professor_id=$3)
    ORDER BY c.ordem DESC, c.id DESC LIMIT $4`, [banca.id, de, para, qtd]);
  if (cand.rows.length) await pool.query('UPDATE red_correcoes SET professor_id=$1 WHERE id = ANY($2::int[])', [para, cand.rows.map((r) => r.id)]);
  if (!banca.professores.includes(para)) {
    banca.professores.push(para);
    await pool.query('UPDATE red_bancas SET professores=$1 WHERE id=$2', [JSON.stringify(banca.professores), banca.id]);
  }
  res.json({ ok: true, movidas: cand.rows.length });
}
app.post('/admin/redacao/banca/:id/remanejar', exigirSenha, redHRemanejar);
app.post('/admin/redacao/banca/:id/encerrar', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const encerrar = !!(req.body || {}).encerrar;
  await pool.query('UPDATE red_bancas SET encerrada=$1 WHERE id=$2', [encerrar, parseInt(req.params.id)]);
  res.json({ ok: true });
});
app.get('/admin/redacao/banca/:id/resultado.csv', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).send('Banco não configurado.');
  const banca = await redBanca(req.params.id);
  if (!banca) return res.status(404).send('Correção não encontrada.');
  const tx = await pool.query('SELECT id,codigo,seq,rec_status,rec_nota,rec_parecer FROM red_textos WHERE banca_id=$1 ORDER BY codigo', [banca.id]);
  const cs = await pool.query('SELECT c.*,p.nome AS prof FROM red_correcoes c LEFT JOIN professores p ON p.id=c.professor_id WHERE c.banca_id=$1', [banca.id]);
  const esc = (v) => '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"';
  const num = (v) => (v == null || v === '' ? '' : String(red2(v)).replace('.', ','));
  const cab = ['Inscrição', 'Nº redação'];
  for (const o of [1, 2, 3]) {
    cab.push(o + 'ª correção - professor');
    banca.topicos.forEach((t) => cab.push(o + 'ª - ' + t.nome));
    cab.push(o + 'ª - nota zero (motivo)', o + 'ª - total');
  }
  cab.push('Nota final', 'Situação', 'Recurso', 'Nota do recurso', 'Parecer do recurso', 'Nota final após recurso');
  const linhas = [cab.map(esc).join(';')];
  const SIT = { concluida: 'Concluída', aguardando_3a: 'Aguardando 3ª correção', em_correcao: 'Em correção' };
  for (const t of tx.rows) {
    const l = cs.rows.filter((c) => c.texto_id === t.id);
    const row = [t.codigo, t.seq];
    for (const o of [1, 2, 3]) {
      const c = l.find((x) => x.ordem === o);
      let n = {}; try { n = JSON.parse((c && c.notas) || '{}'); } catch {}
      const feita = c && c.status === 'feita';
      row.push(c ? (c.prof || '(sem professor)') : '');
      banca.topicos.forEach((_, i) => row.push(feita && !c.zero_motivo ? num(n[i]) : ''));
      row.push(feita ? (c.zero_motivo || '') : '', feita ? num(c.total) : '');
    }
    const r = redFinal(l, banca.discrepancia);
    row.push(r.final == null ? '' : num(r.final), SIT[r.situacao] + (r.final === 0 ? ' — NOTA ZERO' : ''));
    const REC = { deferido: 'Deferido', indeferido: 'Indeferido' };
    const posRec = t.rec_status === 'deferido' && t.rec_nota != null ? Number(t.rec_nota) : r.final;
    row.push(REC[t.rec_status] || '', t.rec_status === 'deferido' ? num(t.rec_nota) : '', t.rec_parecer || '', posRec == null ? '' : num(posRec));
    linhas.push(row.map((v, i) => (typeof v === 'number' ? v : esc(v))).join(';'));
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="resultado-redacoes-' + banca.id + '.csv"');
  res.send('﻿' + linhas.join('\r\n'));
});

// ---- Supervisor: acompanha a correção e decide quem faz a 3ª correção (pode ser ele mesmo).
async function redSupBanca(req, res) {
  if (!pool) { res.status(503).json({ erro: 'Indisponível.' }); return null; }
  const p = await autenticaProfessor(req.body);
  if (!p) { res.status(401).json({ erro: 'Sessão inválida. Entre novamente.' }); return null; }
  if (p.trocar_senha) { res.status(403).json({ erro: 'Crie a sua senha pessoal antes de continuar.', trocar_senha: true }); return null; }
  if (!p.supervisor) { res.status(403).json({ erro: 'Acesso só para supervisor.' }); return null; }
  const banca = await redBanca((req.body || {}).banca_id);
  if (!banca || (banca.empresa_id || null) !== (p.empresa_id || null)) { res.status(404).json({ erro: 'Correção não encontrada.' }); return null; }
  return { p, banca };
}
app.post('/api/redacao/sup/resumo', async (req, res) => {
  const x = await redSupBanca(req, res); if (!x) return;
  const { p, banca } = x;
  const r = await redResumo(banca);
  const cs = await pool.query(`SELECT c.id,c.texto_id,c.ordem,c.professor_id,c.status,c.total,c.zero_motivo,pr.nome prof,t.seq
    FROM red_correcoes c JOIN red_textos t ON t.id=c.texto_id LEFT JOIN professores pr ON pr.id=c.professor_id
    WHERE c.banca_id=$1 AND c.texto_id IN (SELECT texto_id FROM red_correcoes WHERE banca_id=$1 AND ordem=3) ORDER BY t.seq, c.ordem`, [banca.id]);
  const por = {}; cs.rows.forEach((c) => { (por[c.texto_id] = por[c.texto_id] || []).push(c); });
  const nota = (c) => (c && c.status === 'feita' ? (c.zero_motivo ? 0 : Number(c.total)) : null);
  const terceiras = Object.values(por).map((l) => {
    const c1 = l.find((c) => c.ordem === 1), c2 = l.find((c) => c.ordem === 2), c3 = l.find((c) => c.ordem === 3);
    return { correcao_id: c3.id, numero: c3.seq, nota1: nota(c1), prof1: c1 && c1.prof, nota2: nota(c2), prof2: c2 && c2.prof,
      professor_id: c3.professor_id, prof: c3.prof, status: c3.status, nota3: nota(c3), excluir: [c1 && c1.professor_id, c2 && c2.professor_id].filter(Boolean) };
  }).sort((a, b) => (a.status === b.status ? a.numero - b.numero : (a.status === 'feita' ? 1 : -1)));
  const profs = (await pool.query('SELECT id,nome FROM professores WHERE ativo=TRUE AND empresa_id IS NOT DISTINCT FROM $1 ORDER BY nome', [banca.empresa_id])).rows;
  res.json({ ...r, banca: { id: banca.id, titulo: banca.titulo, encerrada: banca.encerrada, pausada: banca.pausada, terceira_liberada: banca.terceira_liberada, discrepancia: banca.discrepancia, professores: banca.professores, duplas: banca.duplas,
      nota_max: banca.nota_max, topicos: banca.topicos, motivos_zero: banca.motivos_zero },
    professores: r.professores.filter((q) => q.na_banca || q.total), terceiras, ativos: profs, eu: p.id });
});
// Supervisor usa as mesmas rotinas do painel do administrador (distribuir, remanejar, trocar professor, lista de redações),
// sempre limitado às correções e aos professores da empresa dele. Enviar imagens, tópicos e excluir continuam só no painel.
function redSupComo(handler, extra) {
  return async (req, res) => {
    const x = await redSupBanca(req, res); if (!x) return;
    if (x.banca.encerrada && extra !== 'leitura') return res.status(400).json({ erro: 'Esta correção está encerrada.' });
    const b = req.body || {};
    const fake = { params: { id: String(x.banca.id) }, query: {}, body: b,
      _sup: { id: x.p.id, banca_id: x.banca.id, empresa_id: x.banca.empresa_id } };
    if (extra === 'correcao') fake.params.id = String(parseInt(b.correcao_id) || 0);
    return handler(fake, res);
  };
}
app.post('/api/redacao/sup/distribuir', redSupComo(redHDistribuir));
app.post('/api/redacao/sup/desfazer', redSupComo(redHDesfazer));
app.post('/api/redacao/sup/configurar', redSupComo(redHBanca));
app.post('/api/redacao/sup/remanejar', redSupComo(redHRemanejar));
app.post('/api/redacao/sup/trocar', redSupComo(redHTrocarProf, 'correcao'));
app.post('/api/redacao/sup/textos', redSupComo(redHTextos, 'leitura'));
// Travar / liberar a correção para os corretores (a supervisão continua configurando e distribuindo).
async function redHPausar(req, res) {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const pausada = !!(req.body || {}).pausada;
  await pool.query('UPDATE red_bancas SET pausada=$1 WHERE id=$2', [pausada, parseInt(req.params.id) || 0]);
  res.json({ ok: true, pausada });
}
app.post('/admin/redacao/banca/:id/pausar', exigirSenha, redHPausar);
// Libera (ou volta a reter) as 3ªs correções de uma correção: enquanto retidas, ninguém abre nem corrige.
async function redHTerceira(req, res) {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const lib = !!(req.body || {}).liberar;
  await pool.query('UPDATE red_bancas SET terceira_liberada=$1 WHERE id=$2', [lib, parseInt(req.params.id) || 0]);
  res.json({ ok: true, terceira_liberada: lib });
}
app.post('/admin/redacao/banca/:id/terceira', exigirSenha, redHTerceira);
app.post('/api/redacao/sup/pausar', redSupComo(redHPausar, 'leitura'));
app.post('/api/redacao/sup/terceira', redSupComo(redHTerceira, 'leitura'));
// ---- Recursos contra a nota da redação (supervisão): busca pela inscrição, vê as correções e registra a decisão ----
async function redSupLogin(req, res) {
  if (!pool) { res.status(503).json({ erro: 'Indisponível.' }); return null; }
  const p = await autenticaProfessor(req.body);
  if (!p) { res.status(401).json({ erro: 'Sessão inválida. Entre novamente.' }); return null; }
  if (p.trocar_senha) { res.status(403).json({ erro: 'Crie a sua senha pessoal antes de continuar.', trocar_senha: true }); return null; }
  if (!p.supervisor) { res.status(403).json({ erro: 'Acesso só para supervisor.' }); return null; }
  return p;
}
app.post('/api/redacao/sup/recurso/buscar', async (req, res) => {
  const p = await redSupLogin(req, res); if (!p) return;
  const q = String((req.body || {}).inscricao || '').trim().toUpperCase().replace(/_/g, '/');
  if (q.length < 3) return res.status(400).json({ erro: 'Digite o número de inscrição (pode ser só o final, ex.: 01097).' });
  const { rows } = await pool.query(`SELECT t.id,t.codigo,t.seq,t.banca_id,b.titulo FROM red_textos t JOIN red_bancas b ON b.id=t.banca_id
    WHERE b.empresa_id IS NOT DISTINCT FROM $1 AND upper(t.codigo) LIKE $2 ORDER BY t.codigo LIMIT 20`, [p.empresa_id, '%' + q + '%']);
  res.json({ achados: rows });
});
app.post('/api/redacao/sup/recurso/abrir', async (req, res) => {
  const p = await redSupLogin(req, res); if (!p) return;
  const id = parseInt((req.body || {}).texto_id) || 0;
  const t = (await pool.query(`SELECT t.*, b.empresa_id FROM red_textos t JOIN red_bancas b ON b.id=t.banca_id WHERE t.id=$1`, [id])).rows[0];
  if (!t || (t.empresa_id || null) !== (p.empresa_id || null)) return res.status(404).json({ erro: 'Redação não encontrada.' });
  const banca = await redBanca(t.banca_id);
  const cs = (await pool.query('SELECT c.*,pr.nome AS prof FROM red_correcoes c LEFT JOIN professores pr ON pr.id=c.professor_id WHERE c.texto_id=$1 ORDER BY c.ordem', [id])).rows;
  const r = redFinal(cs, banca.discrepancia);
  const quem = t.rec_por ? (await pool.query('SELECT nome FROM professores WHERE id=$1', [t.rec_por])).rows[0] : null;
  res.json({ texto_id: t.id, codigo: t.codigo, seq: t.seq, banca: { id: banca.id, titulo: banca.titulo, nota_max: banca.nota_max, topicos: banca.topicos },
    imagem: t.imagem ? ('data:' + (t.mime || 'image/jpeg') + ';base64,' + t.imagem.toString('base64')) : null,
    correcoes: cs.map((c) => { let n = {}; try { n = JSON.parse(c.notas || '{}'); } catch {} return { ordem: c.ordem, prof: c.prof, status: c.status, total: c.total == null ? null : Number(c.total), zero_motivo: c.zero_motivo, notas: n }; }),
    final: r.final, situacao: r.situacao,
    recurso: { status: t.rec_status || '', nota: t.rec_nota == null ? null : Number(t.rec_nota), parecer: t.rec_parecer || '', em: t.rec_em, por: quem ? quem.nome : null } });
});
app.post('/api/redacao/sup/recurso/salvar', async (req, res) => {
  const p = await redSupLogin(req, res); if (!p) return;
  const b = req.body || {};
  const id = parseInt(b.texto_id) || 0;
  const t = (await pool.query(`SELECT t.id, t.banca_id, b.empresa_id FROM red_textos t JOIN red_bancas b ON b.id=t.banca_id WHERE t.id=$1`, [id])).rows[0];
  if (!t || (t.empresa_id || null) !== (p.empresa_id || null)) return res.status(404).json({ erro: 'Redação não encontrada.' });
  const st = String(b.status || '');
  if (st === '') { await pool.query('UPDATE red_textos SET rec_status=NULL,rec_nota=NULL,rec_parecer=NULL,rec_em=NULL,rec_por=NULL WHERE id=$1', [id]); return res.json({ ok: true }); }
  if (!['deferido', 'indeferido'].includes(st)) return res.status(400).json({ erro: 'Escolha Deferido ou Indeferido.' });
  const banca = await redBanca(t.banca_id);
  let nota = null;
  if (st === 'deferido') {
    nota = Number(String(b.nota == null ? '' : b.nota).replace(',', '.'));
    if (!isFinite(nota) || String(b.nota).trim() === '' || nota < 0 || nota > banca.nota_max) return res.status(400).json({ erro: 'Informe a nova nota (de 0 a ' + banca.nota_max + ').' });
    nota = red2(nota);
  }
  await pool.query('UPDATE red_textos SET rec_status=$1,rec_nota=$2,rec_parecer=$3,rec_em=now(),rec_por=$4 WHERE id=$5',
    [st, nota, String(b.parecer || '').trim().slice(0, 4000), p.id, id]);
  res.json({ ok: true });
});
app.post('/api/redacao/sup/recurso/lista', async (req, res) => {
  const p = await redSupLogin(req, res); if (!p) return;
  const { rows } = await pool.query(`SELECT t.id,t.codigo,t.seq,t.rec_status,t.rec_nota,t.rec_em,b.titulo,b.id banca_id,b.discrepancia FROM red_textos t JOIN red_bancas b ON b.id=t.banca_id
    WHERE b.empresa_id IS NOT DISTINCT FROM $1 AND t.rec_status IS NOT NULL ORDER BY b.titulo, t.codigo`, [p.empresa_id]);
  const out = [];
  for (const r of rows) {
    const cs = (await pool.query('SELECT ordem,status,total FROM red_correcoes WHERE texto_id=$1', [r.id])).rows;
    const f = redFinal(cs, Number(r.discrepancia));
    out.push({ texto_id: r.id, codigo: r.codigo, seq: r.seq, titulo: r.titulo, status: r.rec_status, nota: r.rec_nota == null ? null : Number(r.rec_nota), antes: f.final });
  }
  res.json({ recursos: out });
});
app.post('/api/redacao/sup/atribuir', async (req, res) => {
  const x = await redSupBanca(req, res); if (!x) return;
  const { p, banca } = x;
  const b = req.body || {};
  const para = b.professor_id === 'eu' ? p.id : parseInt(b.professor_id) || 0;
  const { rows } = await pool.query('SELECT * FROM red_correcoes WHERE id=$1 AND banca_id=$2', [parseInt(b.correcao_id) || 0, banca.id]);
  if (!rows.length) return res.status(404).json({ erro: 'Correção não encontrada.' });
  const c = rows[0];
  if (c.ordem !== 3) return res.status(400).json({ erro: 'O supervisor só define quem faz a 3ª correção.' });
  if (c.status === 'feita') return res.status(400).json({ erro: 'Esta 3ª correção já foi feita.' });
  const pe = await pool.query('SELECT id FROM professores WHERE id=$1 AND ativo=TRUE AND empresa_id IS NOT DISTINCT FROM $2', [para, banca.empresa_id]);
  if (!pe.rows.length) return res.status(400).json({ erro: 'Escolha um professor ativo.' });
  const outro = await pool.query('SELECT 1 FROM red_correcoes WHERE texto_id=$1 AND professor_id=$2 AND id<>$3', [c.texto_id, para, c.id]);
  if (outro.rows.length) return res.status(400).json({ erro: 'Este professor já fez a 1ª ou a 2ª correção desta redação. Escolha outro.' });
  await pool.query('UPDATE red_correcoes SET professor_id=$1 WHERE id=$2', [para, c.id]);
  if (!banca.professores.includes(para)) {
    banca.professores.push(para);
    await pool.query('UPDATE red_bancas SET professores=$1 WHERE id=$2', [JSON.stringify(banca.professores), banca.id]);
  }
  res.json({ ok: true });
});

// ---- Professor (mesmo login da Área do Professor)
async function redProfCorrecao(p, id) {
  const { rows } = await pool.query(`SELECT c.*, t.seq, t.codigo FROM red_correcoes c JOIN red_textos t ON t.id=c.texto_id
    WHERE c.id=$1 AND c.professor_id=$2`, [parseInt(id) || 0, p.id]);
  return rows[0] || null;
}
async function redPayload(c, banca, p) {
  const img = await pool.query('SELECT mime,imagem FROM red_textos WHERE id=$1', [c.texto_id]);
  const prog = await pool.query(`SELECT COUNT(*)::int total, COUNT(*) FILTER (WHERE status='feita')::int feitas
    FROM red_correcoes WHERE banca_id=$1 AND professor_id=$2`, [banca.id, p.id]);
  let notas = {}; try { notas = JSON.parse(c.notas || '{}'); } catch {}
  return {
    correcao_id: c.id, numero: c.seq, status: c.status, notas, zero_motivo: c.zero_motivo || '',
    total: c.total == null ? null : Number(c.total), terceira: c.ordem === 3,
    imagem: img.rows.length ? ('data:' + (img.rows[0].mime || 'image/jpeg') + ';base64,' + img.rows[0].imagem.toString('base64')) : null,
    banca: { id: banca.id, titulo: banca.titulo, nota_max: banca.nota_max, topicos: banca.topicos, motivos_zero: banca.motivos_zero, encerrada: banca.encerrada },
    progresso: prog.rows[0],
  };
}
app.post('/api/redacao/bancas', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const p = await autenticaProfessor(req.body);
  if (!p) return res.status(401).json({ erro: 'E-mail ou senha inválidos.' });
  const { rows } = await pool.query(`SELECT b.id,b.titulo,b.encerrada,b.pausada,
    COUNT(c.id)::int total, COUNT(c.id) FILTER (WHERE c.status='feita')::int feitas
    FROM red_bancas b JOIN red_correcoes c ON c.banca_id=b.id AND c.professor_id=$1
    GROUP BY b.id ORDER BY b.id DESC`, [p.id]);
  let sup = null;
  if (p.supervisor) {
    const sb = await pool.query(`SELECT b.id,b.titulo,b.encerrada,b.pausada,(SELECT COUNT(*)::int FROM red_textos t WHERE t.banca_id=b.id) textos,
      (SELECT COUNT(*)::int FROM red_correcoes c WHERE c.banca_id=b.id AND c.status='feita') feitas,
      (SELECT COUNT(*)::int FROM red_correcoes c WHERE c.banca_id=b.id) total,
      (SELECT COUNT(*)::int FROM red_correcoes c WHERE c.banca_id=b.id AND c.ordem=3 AND c.professor_id IS NULL AND c.status='pendente') terceiras_sem_prof
      FROM red_bancas b WHERE b.empresa_id IS NOT DISTINCT FROM $1 ORDER BY b.id DESC`, [p.empresa_id]);
    sup = sb.rows;
  }
  res.json({ nome: p.nome, bancas: rows, supervisor: !!p.supervisor, sup_bancas: sup, trocar_senha: !!p.trocar_senha });
});
app.post('/api/redacao/proxima', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const p = await autenticaProfessor(req.body);
  if (!p) return res.status(401).json({ erro: 'Sessão inválida. Entre novamente.' });
  if (p.trocar_senha) return res.status(403).json({ erro: 'Crie a sua senha pessoal antes de continuar.', trocar_senha: true });
  const banca = await redBanca((req.body || {}).banca_id);
  if (!banca) return res.status(404).json({ erro: 'Correção não encontrada.' });
  if (banca.pausada && !p.supervisor) return res.status(403).json({ erro: 'Esta correção ainda não foi liberada pela supervisão. Aguarde.' });
  const { rows } = await pool.query(`SELECT c.*, t.seq FROM red_correcoes c JOIN red_textos t ON t.id=c.texto_id
    WHERE c.banca_id=$1 AND c.professor_id=$2 AND c.status='pendente' AND (c.ordem<>3 OR $3) ORDER BY c.ordem DESC, t.seq LIMIT 1`, [banca.id, p.id, banca.terceira_liberada]);
  if (!rows.length) {
    const prog = await pool.query(`SELECT COUNT(*)::int total, COUNT(*) FILTER (WHERE status='feita')::int feitas,
      COUNT(*) FILTER (WHERE status='pendente' AND ordem=3)::int terceiras_retidas
      FROM red_correcoes WHERE banca_id=$1 AND professor_id=$2`, [banca.id, p.id]);
    const pr = prog.rows[0]; if (banca.terceira_liberada) pr.terceiras_retidas = 0;
    return res.json({ fim: true, progresso: pr, banca: { id: banca.id, titulo: banca.titulo } });
  }
  res.json(await redPayload(rows[0], banca, p));
});
app.post('/api/redacao/abrir', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const p = await autenticaProfessor(req.body);
  if (!p) return res.status(401).json({ erro: 'Sessão inválida. Entre novamente.' });
  if (p.trocar_senha) return res.status(403).json({ erro: 'Crie a sua senha pessoal antes de continuar.', trocar_senha: true });
  const c = await redProfCorrecao(p, (req.body || {}).correcao_id);
  if (!c) return res.status(404).json({ erro: 'Redação não encontrada.' });
  const banca = await redBanca(c.banca_id);
  if (banca.pausada && !p.supervisor) return res.status(403).json({ erro: 'Esta correção ainda não foi liberada pela supervisão. Aguarde.' });
  if (c.ordem === 3 && !banca.terceira_liberada) return res.status(403).json({ erro: 'A 3ª correção ainda não foi liberada pela coordenação. Ela fica para o final.' });
  res.json(await redPayload(c, banca, p));
});
app.post('/api/redacao/minhas', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const p = await autenticaProfessor(req.body);
  if (!p) return res.status(401).json({ erro: 'Sessão inválida. Entre novamente.' });
  if (p.trocar_senha) return res.status(403).json({ erro: 'Crie a sua senha pessoal antes de continuar.', trocar_senha: true });
  const bid = parseInt((req.body || {}).banca_id) || 0;
  const bm = await redBanca(bid); const lib3 = !!(bm && bm.terceira_liberada);
  const { rows } = await pool.query(`SELECT c.id, t.seq, c.status, c.total, c.zero_motivo, c.ordem, c.corrigido_em
    FROM red_correcoes c JOIN red_textos t ON t.id=c.texto_id WHERE c.banca_id=$1 AND c.professor_id=$2 ORDER BY t.seq`,
    [bid, p.id]);
  res.json({ correcoes: rows.map((r) => ({ ...r, total: r.total == null ? null : Number(r.total), terceira: r.ordem === 3, retida: r.ordem === 3 && !lib3 })) });
});
app.post('/api/redacao/salvar', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const p = await autenticaProfessor(req.body);
  if (!p) return res.status(401).json({ erro: 'Sessão inválida. Entre novamente.' });
  if (p.trocar_senha) return res.status(403).json({ erro: 'Crie a sua senha pessoal antes de continuar.', trocar_senha: true });
  const b = req.body || {};
  const c = await redProfCorrecao(p, b.correcao_id);
  if (!c) return res.status(404).json({ erro: 'Redação não encontrada.' });
  const banca = await redBanca(c.banca_id);
  if (banca.encerrada) return res.status(400).json({ erro: 'Esta correção foi encerrada pela coordenação. Não é mais possível alterar notas.' });
  if (banca.pausada && !p.supervisor) return res.status(403).json({ erro: 'Esta correção ainda não foi liberada pela supervisão. Aguarde.' });
  if (c.ordem === 3 && !banca.terceira_liberada) return res.status(403).json({ erro: 'A 3ª correção ainda não foi liberada pela coordenação. Ela fica para o final.' });
  if (!banca.topicos.length) return res.status(400).json({ erro: 'Os tópicos desta correção ainda não foram cadastrados.' });
  const v = redValidarNotas(banca, b.notas, String(b.zero_motivo || '').trim() || null);
  if (v.erro) return res.status(400).json({ erro: v.erro });
  await pool.query("UPDATE red_correcoes SET notas=$1,zero_motivo=$2,total=$3,status='feita',corrigido_em=now() WHERE id=$4",
    [JSON.stringify(v.notas), v.zero, v.total, c.id]);
  await redVerificar3a(c.texto_id, banca);
  res.json({ ok: true, total: v.total });
});

app.get('/e/:slug', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

// ---- Professores: admin ------------------------------------
app.get('/admin/professores.json', exigirSenha, async (req, res) => {
  if (!pool) return res.json({ professores: [] });
  const emp = parseInt(req.query.empresa) || 0;
  const w = emp ? 'WHERE p.empresa_id=$1' : ''; const p = emp ? [emp] : [];
  const { rows } = await pool.query(`SELECT p.id,p.nome,p.email,p.disciplina,p.ativo,p.empresa_id,p.supervisor,
    (SELECT COUNT(*)::int FROM questoes q WHERE q.professor_id=p.id) AS questoes FROM professores p ${w} ORDER BY p.nome`, p);
  res.json({ professores: rows });
});
app.post('/admin/professor', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const b = req.body || {};
  const nome = String(b.nome || '').trim().slice(0, 120);
  const email = String(b.email || '').trim().toLowerCase().slice(0, 160);
  const disc = String(b.disciplina || '').trim().slice(0, 120);
  const emp = parseInt(b.empresa_id) || null;
  const senha = String(b.senha || '');
  if (!nome) return res.status(400).json({ erro: 'Informe o nome.' });
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ erro: 'Informe um e-mail válido (é o login).' });
  const dup = await pool.query('SELECT id FROM professores WHERE email=$1 AND id<>$2', [email, b.id || 0]);
  if (dup.rows.length) return res.status(400).json({ erro: 'Já existe um professor com este e-mail.' });
  if (b.id) {
    if (senha) {
      if (senha.length < 6) return res.status(400).json({ erro: 'A senha deve ter ao menos 6 caracteres.' });
      await pool.query('UPDATE professores SET nome=$1,email=$2,disciplina=$3,ativo=$4,empresa_id=$5,senha_hash=$6,trocar_senha=FALSE WHERE id=$7', [nome, email, disc, b.ativo !== false, emp, hashSenha(senha), b.id]);
    } else {
      await pool.query('UPDATE professores SET nome=$1,email=$2,disciplina=$3,ativo=$4,empresa_id=$5 WHERE id=$6', [nome, email, disc, b.ativo !== false, emp, b.id]);
    }
    await pool.query('UPDATE professores SET supervisor=$1 WHERE id=$2', [b.supervisor === true, b.id]);
    return res.json({ ok: true, id: b.id });
  }
  if (senha.length < 6) return res.status(400).json({ erro: 'Defina uma senha com ao menos 6 caracteres.' });
  const r = await pool.query('INSERT INTO professores (empresa_id,nome,email,senha_hash,disciplina,supervisor) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [emp, nome, email, hashSenha(senha), disc, b.supervisor === true]);
  res.json({ ok: true, id: r.rows[0].id });
});
// Importação em lote: cada linha "Nome; e-mail". Cria quem ainda não existe, com senha gerada (devolvida uma única vez).
// Gera senhas novas para os professores marcados (a senha antiga deixa de valer) e devolve a lista uma única vez.
app.post('/admin/professores/novas-senhas', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const ids = (Array.isArray((req.body || {}).ids) ? req.body.ids : []).map((x) => parseInt(x)).filter(Boolean);
  if (!ids.length) return res.status(400).json({ erro: 'Marque pelo menos um professor.' });
  const { rows } = await pool.query('SELECT id,nome,email FROM professores WHERE id = ANY($1::int[]) ORDER BY nome', [ids]);
  const out = [];
  for (const p of rows) {
    const senha = senhaProvisoria();
    await pool.query('UPDATE professores SET senha_hash=$1, trocar_senha=FALSE WHERE id=$2', [hashSenha(senha), p.id]);
    out.push({ nome: p.nome, email: p.email, senha, situacao: 'senha nova' });
  }
  res.json({ ok: true, resultado: out });
});
// O próprio professor troca a senha (obrigatório no primeiro acesso quando a coordenação deu uma senha inicial igual para todos).
app.post('/api/professor/senha', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const p = await autenticaProfessor(req.body);
  if (!p) return res.status(401).json({ erro: 'Senha atual incorreta.' });
  const nova = String((req.body || {}).nova || '');
  if (nova.length < 6) return res.status(400).json({ erro: 'A nova senha precisa ter pelo menos 6 caracteres.' });
  if (nova === String(req.body.senha || '')) return res.status(400).json({ erro: 'A nova senha precisa ser diferente da atual.' });
  if (/^(\d)\1+$/.test(nova) || ['123456', '1234567', '12345678', '654321', 'senha123', 'abcdef'].includes(nova.toLowerCase())) return res.status(400).json({ erro: 'Escolha uma senha menos óbvia.' });
  await pool.query('UPDATE professores SET senha_hash=$1, trocar_senha=FALSE WHERE id=$2', [hashSenha(nova), p.id]);
  res.json({ ok: true });
});
// Senha inicial igual para os marcados: no primeiro acesso cada um é obrigado a criar a sua.
app.post('/admin/professores/senha-inicial', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const ids = (Array.isArray((req.body || {}).ids) ? req.body.ids : []).map((x) => parseInt(x)).filter(Boolean);
  const senha = String((req.body || {}).senha || '');
  if (!ids.length) return res.status(400).json({ erro: 'Marque pelo menos um professor.' });
  if (senha.length < 6) return res.status(400).json({ erro: 'A senha inicial precisa ter pelo menos 6 caracteres.' });
  const r = await pool.query('UPDATE professores SET senha_hash=$1, trocar_senha=TRUE WHERE id = ANY($2::int[])', [hashSenha(senha), ids]);
  res.json({ ok: true, alterados: r.rowCount });
});
app.post('/admin/professores/importar', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const b = req.body || {}; const emp = parseInt(b.empresa_id) || null;
  const disc = String(b.disciplina || '').trim().slice(0, 120);
  const linhas = Array.isArray(b.linhas) ? b.linhas.slice(0, 500) : [];
  const out = [];
  for (const l of linhas) {
    const nome = String(l && l.nome || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    const email = String(l && l.email || '').trim().toLowerCase().slice(0, 160);
    if (!nome || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { out.push({ nome, email, situacao: 'ignorado: nome ou e-mail inválido' }); continue; }
    const ex = await pool.query('SELECT id FROM professores WHERE email=$1', [email]);
    if (ex.rows.length) { out.push({ nome, email, situacao: 'já cadastrado (senha não alterada)' }); continue; }
    const senha = senhaProvisoria();
    await pool.query('INSERT INTO professores (empresa_id,nome,email,senha_hash,disciplina) VALUES ($1,$2,$3,$4,$5)', [emp, nome, email, hashSenha(senha), disc]);
    out.push({ nome, email, senha, situacao: 'criado' });
  }
  res.json({ ok: true, resultado: out });
});
app.delete('/admin/professor/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const rf = await pool.query("SELECT COUNT(*)::int n FROM red_correcoes WHERE professor_id=$1 AND status='feita'", [req.params.id]);
  if (rf.rows[0].n) return res.status(400).json({ erro: 'Este professor já corrigiu ' + rf.rows[0].n + ' redação(ões). Em vez de excluir, desmarque "Ativo" para bloquear o acesso.' });
  await pool.query('UPDATE red_correcoes SET professor_id=NULL WHERE professor_id=$1', [req.params.id]);
  await pool.query('UPDATE questoes SET professor_id=NULL WHERE professor_id=$1', [req.params.id]);
  await pool.query('DELETE FROM professores WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

// ---- Área do Professor -------------------------------------
async function autenticaProfessor(b) {
  const email = String((b || {}).email || '').trim().toLowerCase();
  const senha = String((b || {}).senha || '');
  if (!email || !senha) return null;
  const { rows } = await pool.query('SELECT * FROM professores WHERE email=$1 AND ativo=TRUE', [email]);
  if (!rows.length || !verificaSenha(senha, rows[0].senha_hash)) return null;
  return rows[0];
}
app.post('/api/professor/login', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const p = await autenticaProfessor(req.body);
  if (!p) return res.status(401).json({ erro: 'E-mail ou senha inválidos.' });
  const emp = await pool.query('SELECT nome, slug, (logo_dados IS NOT NULL) AS tem_logo, id FROM empresas WHERE id=$1', [p.empresa_id]);
  res.json({ ok: true, nome: p.nome, disciplina: p.disciplina || '', empresa: emp.rows[0] || null });
});
// Empresas ativas + concursos de cada uma + cargos de cada concurso.
// Alimenta os três selects em cascata do formulário do professor.
app.post('/api/professor/opcoes', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const p = await autenticaProfessor(req.body);
  if (!p) return res.status(401).json({ erro: 'Sessão inválida. Entre novamente.' });
  const emps = await pool.query('SELECT id, nome, slug FROM empresas WHERE ativa=TRUE ORDER BY nome');
  const cons = await pool.query('SELECT id, empresa_id, titulo, cargos, aberto FROM concursos ORDER BY criado_em DESC');
  const empresas = emps.rows.map((e) => ({
    id: e.id, nome: e.nome, slug: e.slug,
    concursos: cons.rows.filter((c) => c.empresa_id === e.id).map((c) => {
      let cg = []; try { cg = JSON.parse(c.cargos || '[]'); } catch {}
      return { id: c.id, titulo: c.titulo, aberto: c.aberto, cargos: cg };
    }),
  }));
  res.json({ empresas, empresa_padrao: p.empresa_id || null });
});
app.post('/api/professor/questoes', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const p = await autenticaProfessor(req.body);
  if (!p) return res.status(401).json({ erro: 'Sessão inválida. Entre novamente.' });
  const { rows } = await pool.query(`SELECT qa.id,qa.enunciado,qa.alternativas,qa.correta,qa.disciplina,qa.nivel,qa.cargo,qa.cargos,
    qa.empresa_id,qa.concurso_id,(qa.imagem_dados IS NOT NULL) AS tem_imagem,
    e.nome AS empresa_nome, c.titulo AS concurso_titulo
    FROM questoes qa LEFT JOIN empresas e ON e.id=qa.empresa_id LEFT JOIN concursos c ON c.id=qa.concurso_id
    WHERE qa.professor_id=$1 ORDER BY qa.id DESC LIMIT 500`, [p.id]);
  res.json({ questoes: rows.map((r) => {
    let a = []; try { a = JSON.parse(r.alternativas || '[]'); } catch {}
    let cg = []; try { cg = JSON.parse(r.cargos || '[]'); } catch {}
    if (!cg.length && r.cargo) cg = [r.cargo];
    return { ...r, alternativas: a, cargos: cg };
  }) });
});
app.post('/api/professor/questao', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const b = req.body || {};
  const p = await autenticaProfessor(b);
  if (!p) return res.status(401).json({ erro: 'Sessão inválida. Entre novamente.' });
  const enunciado = String(b.enunciado || '').trim();
  const alts = Array.isArray(b.alternativas) ? b.alternativas.map((x) => String(x || '').trim()).filter((x) => x !== '') : [];
  const correta = Math.max(0, Math.min(alts.length - 1, parseInt(b.correta) || 0));
  if (!enunciado) return res.status(400).json({ erro: 'Informe o enunciado.' });
  if (alts.length < 2) return res.status(400).json({ erro: 'Informe pelo menos 2 alternativas.' });

  // Empresa + concurso: o concurso precisa pertencer mesmo à empresa escolhida.
  const empId = parseInt(b.empresa_id) || 0;
  const conId = parseInt(b.concurso_id) || 0;
  if (!empId) return res.status(400).json({ erro: 'Selecione a empresa.' });
  if (!conId) return res.status(400).json({ erro: 'Selecione o concurso.' });
  const emp = await pool.query('SELECT id FROM empresas WHERE id=$1 AND ativa=TRUE', [empId]);
  if (!emp.rows.length) return res.status(400).json({ erro: 'Empresa inválida.' });
  const con = await pool.query('SELECT id, cargos FROM concursos WHERE id=$1 AND empresa_id=$2', [conId, empId]);
  if (!con.rows.length) return res.status(400).json({ erro: 'Este concurso não pertence à empresa selecionada.' });

  // Cargos: só valem os que existem no concurso. Vazio = questão vale para todos.
  let doConcurso = []; try { doConcurso = JSON.parse(con.rows[0].cargos || '[]'); } catch {}
  const pedidos = Array.isArray(b.cargos) ? b.cargos.map((c) => String(c || '').trim()).filter(Boolean) : [];
  const cargos = [...new Set(pedidos.filter((c) => doConcurso.includes(c)))];
  if (pedidos.length && !cargos.length) return res.status(400).json({ erro: 'Os cargos enviados não existem neste concurso.' });

  const disc = String(b.disciplina || p.disciplina || '').trim().slice(0, 120);
  const nivel = String(b.nivel || '').trim().slice(0, 40);
  const cargoTxt = cargos.join(', ').slice(0, 120); // compatibilidade com telas antigas
  if (b.id) {
    const own = await pool.query('SELECT id FROM questoes WHERE id=$1 AND professor_id=$2', [b.id, p.id]);
    if (!own.rows.length) return res.status(403).json({ erro: 'Você só pode editar as suas questões.' });
    await pool.query('UPDATE questoes SET enunciado=$1,alternativas=$2,correta=$3,disciplina=$4,nivel=$5,cargo=$6,cargos=$7,empresa_id=$8,concurso_id=$9 WHERE id=$10',
      [enunciado, JSON.stringify(alts), correta, disc, nivel, cargoTxt, JSON.stringify(cargos), empId, conId, b.id]);
    return res.json({ ok: true, id: b.id });
  }
  const r = await pool.query('INSERT INTO questoes (enunciado,alternativas,correta,disciplina,nivel,cargo,cargos,professor_id,empresa_id,concurso_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
    [enunciado, JSON.stringify(alts), correta, disc, nivel, cargoTxt, JSON.stringify(cargos), p.id, empId, conId]);
  res.json({ ok: true, id: r.rows[0].id });
});
app.post('/api/professor/questao/excluir', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const b = req.body || {};
  const p = await autenticaProfessor(b);
  if (!p) return res.status(401).json({ erro: 'Sessão inválida.' });
  const r = await pool.query('DELETE FROM questoes WHERE id=$1 AND professor_id=$2', [parseInt(b.id), p.id]);
  if (!r.rowCount) return res.status(403).json({ erro: 'Você só pode excluir as suas questões.' });
  res.json({ ok: true });
});
app.post('/api/professor/questao/imagem', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  const b = req.body || {};
  const p = await autenticaProfessor(b);
  if (!p) return res.status(401).json({ erro: 'Sessão inválida.' });
  const own = await pool.query('SELECT id FROM questoes WHERE id=$1 AND professor_id=$2', [parseInt(b.id), p.id]);
  if (!own.rows.length) return res.status(403).json({ erro: 'Questão não encontrada.' });
  const buf = decodeB64(b.dataBase64);
  if (!buf) return res.status(400).json({ erro: 'Selecione uma imagem.' });
  const mime = mimeDe(buf);
  if (mime !== 'image/jpeg' && mime !== 'image/png') return res.status(400).json({ erro: 'Envie JPG ou PNG.' });
  if (buf.length > 3 * 1024 * 1024) return res.status(400).json({ erro: 'Imagem muito grande (máx. 3 MB).' });
  await pool.query('UPDATE questoes SET imagem_mime=$1,imagem_dados=$2 WHERE id=$3', [mime, buf, parseInt(b.id)]);
  res.json({ ok: true });
});
app.get('/api/professor/questao/:id/imagem', async (req, res) => {
  if (!pool) return res.status(503).send('Indisponível.');
  const p = await autenticaProfessor({ email: req.query.email, senha: req.query.senha });
  if (!p) return res.status(401).send('Sessão inválida.');
  const { rows } = await pool.query('SELECT imagem_mime,imagem_dados FROM questoes WHERE id=$1 AND professor_id=$2', [parseInt(req.params.id), p.id]);
  if (!rows.length || !rows[0].imagem_dados) return res.status(404).send('Sem imagem.');
  res.setHeader('Content-Type', rows[0].imagem_mime || 'image/png');
  res.send(rows[0].imagem_dados);
});

app.get('/admin', exigirSenha, (req, res) => res.send(PAINEL_HTML));

// Apaga TODOS os candidatos de um concurso (desfaz uma importação errada).
// Mantém o concurso, as provas, as questões, escolas e etapas.
app.post('/admin/concurso/:id/limpar-candidatos', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const id = parseInt(req.params.id);
  if (!id) return res.status(400).json({ erro: 'Concurso inválido.' });
  if (String((req.body || {}).confirmar || '') !== 'EXCLUIR') return res.status(400).json({ erro: 'Confirmação inválida.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const n = await client.query('SELECT COUNT(*)::int c FROM candidatos WHERE concurso_id=$1', [id]);
    // CPFs deste concurso, para limpar depois os logins que ficarem órfãos
    const cpfs = await client.query('SELECT DISTINCT cpf FROM candidatos WHERE concurso_id=$1', [id]);
    await client.query('DELETE FROM titulos WHERE candidato_id IN (SELECT id FROM candidatos WHERE concurso_id=$1)', [id]);
    await client.query('DELETE FROM prova_respostas WHERE candidato_id IN (SELECT id FROM candidatos WHERE concurso_id=$1)', [id]);
    await client.query('DELETE FROM recursos WHERE candidato_id IN (SELECT id FROM candidatos WHERE concurso_id=$1)', [id]).catch(() => {});
    await client.query('DELETE FROM candidatos WHERE concurso_id=$1', [id]);
    // Só remove o login de quem não sobrou em nenhum outro concurso
    let logins = 0;
    const lista = cpfs.rows.map((r) => r.cpf).filter(Boolean);
    if (lista.length) {
      const del = await client.query(`DELETE FROM candidato_login WHERE cpf = ANY($1::text[])
        AND cpf NOT IN (SELECT cpf FROM candidatos)`, [lista]);
      logins = del.rowCount || 0;
    }
    await client.query('COMMIT');
    res.json({ ok: true, excluidos: n.rows[0].c, logins });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ erro: 'Falha ao limpar: ' + e.message });
  } finally { client.release(); }
});

app.delete('/admin/concurso/:id', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  const id = parseInt(req.params.id);
  if (!id) return res.status(400).json({ erro: 'Concurso inválido.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM titulos WHERE candidato_id IN (SELECT id FROM candidatos WHERE concurso_id=$1)', [id]);
    await client.query('DELETE FROM prova_respostas WHERE candidato_id IN (SELECT id FROM candidatos WHERE concurso_id=$1) OR prova_id IN (SELECT id FROM provas_online WHERE concurso_id=$1)', [id]);
    await client.query('DELETE FROM provas_online WHERE concurso_id=$1', [id]);
    await client.query('DELETE FROM candidatos WHERE concurso_id=$1', [id]);
    await client.query('DELETE FROM salas WHERE escola_id IN (SELECT id FROM escolas WHERE concurso_id=$1)', [id]);
    await client.query('DELETE FROM escolas WHERE concurso_id=$1', [id]);
    await client.query('DELETE FROM etapa_arquivos WHERE etapa_id IN (SELECT id FROM etapas WHERE concurso_id=$1)', [id]);
    await client.query('DELETE FROM etapas WHERE concurso_id=$1', [id]);
    await client.query('DELETE FROM documentos WHERE concurso_id=$1', [id]);
    await client.query('DELETE FROM edital_pdf WHERE concurso_id=$1', [id]);
    await client.query('DELETE FROM brasao WHERE concurso_id=$1', [id]);
    await client.query('DELETE FROM concursos WHERE id=$1', [id]);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    await client.query('ROLLBACK');
    res.status(500).json({ erro: 'Falha ao excluir: ' + e.message });
  } finally {
    client.release();
  }
});
const PAINEL_HTML = require('./painel.js');

// Rede de segurança: erro não tratado em rota de dados responde JSON, nunca a
// página HTML de erro (que quebrava o front com "Unexpected token '<'").
// ================= VISTA DA FOLHA DE RESPOSTAS =================
// Página pública /vista.html?c=<ref>: o candidato informa inscrição + nº da
// identidade e vê a imagem do cartão-resposta e as notas. Os dados são
// carregados pelo admin em lotes (o navegador lê o ZIP e manda em partes).
async function vistaTabelas() {
  await pool.query(`CREATE TABLE IF NOT EXISTS vista_conjuntos (id SERIAL PRIMARY KEY, ref TEXT UNIQUE,
    titulo TEXT, subtitulo TEXT, ativo BOOLEAN DEFAULT FALSE, criado_em TIMESTAMPTZ DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS vista_cartoes (conjunto_id INT, inscricao TEXT, ident TEXT,
    nome TEXT, notas TEXT, total TEXT, img_mime TEXT, img BYTEA, PRIMARY KEY (conjunto_id, inscricao))`);
  await pool.query(`ALTER TABLE vista_conjuntos ADD COLUMN IF NOT EXISTS campo TEXT DEFAULT 'nascimento'`);
  await pool.query(`ALTER TABLE vista_conjuntos ADD COLUMN IF NOT EXISTS empresa_id INT`);
  // Links de vista antigos (sem empresa) eram todos do Colégio Pedro II: ficam com a empresa dona desses concursos.
  await pool.query(`UPDATE vista_conjuntos SET empresa_id=(SELECT c.empresa_id FROM concursos c WHERE c.titulo ILIKE '%pedro ii%' AND c.empresa_id IS NOT NULL
      GROUP BY c.empresa_id ORDER BY count(*) DESC LIMIT 1) WHERE empresa_id IS NULL`).catch(() => {});
}
let _vistaOk = null;
function vistaPronta() { if (!_vistaOk) _vistaOk = vistaTabelas().catch((e) => { _vistaOk = null; throw e; }); return _vistaOk; }
const normInsc = (s) => String(s || '').toUpperCase().replace(/\s+/g, '');
const normIdent = (s) => String(s || '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^0+/, '');
// Chave de acesso: data de nascimento (padrão) ou nº da identidade, conforme o link.
function normNasc(s) {
  const v = String(s || '').trim();
  let m = v.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return m[1] + m[2].padStart(2, '0') + m[3].padStart(2, '0');
  m = v.match(/^(\d{1,2})\D+(\d{1,2})\D+(\d{4})$/);
  if (m) return m[3] + m[2].padStart(2, '0') + m[1].padStart(2, '0');
  m = v.replace(/\D/g, '').match(/^(\d{2})(\d{2})(\d{4})$/);
  if (m) return m[3] + m[2] + m[1];
  return '';
}
const normChave = (campo, s) => (campo === 'identidade' ? normIdent(s) : normNasc(s));

app.get('/admin/vista/conjuntos', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  await vistaPronta();
  const { rows } = await pool.query(`SELECT c.id, c.ref, c.titulo, c.subtitulo, c.ativo, c.campo,
      (SELECT count(*) FROM vista_cartoes v WHERE v.conjunto_id=c.id)::int AS qtd,
      (SELECT coalesce(sum(octet_length(img)),0) FROM vista_cartoes v WHERE v.conjunto_id=c.id)::bigint AS bytes
    FROM vista_conjuntos c ${req.admin && !req.admin.master ? 'WHERE c.empresa_id=' + Number(req.admin.empresa_id) : ''} ORDER BY c.id DESC`);
  res.json(rows);
});
app.post('/admin/vista/conjunto', exigirSenha, async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Banco não configurado.' });
  await vistaPronta();
  const b = req.body || {};
  const ref = String(b.ref || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (!ref) return res.status(400).json({ erro: 'Informe o código do link (ex.: pedro2-6ano).' });
  const titulo = String(b.titulo || '').trim().slice(0, 200), sub = String(b.subtitulo || '').trim().slice(0, 300);
  const campo = b.campo === 'identidade' ? 'identidade' : 'nascimento';
  const empV = (req.admin && !req.admin.master) ? req.admin.empresa_id : (parseInt(b.empresa_id) || null);
  const { rows } = await pool.query(`INSERT INTO vista_conjuntos (ref,titulo,subtitulo,campo,empresa_id) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (ref) DO UPDATE SET titulo=EXCLUDED.titulo, subtitulo=EXCLUDED.subtitulo, campo=EXCLUDED.campo,
      empresa_id=COALESCE(vista_conjuntos.empresa_id, EXCLUDED.empresa_id) RETURNING id`, [ref, titulo, sub, campo, empV]);
  res.json({ ok: true, id: rows[0].id, ref });
});
app.post('/admin/vista/conjunto/:id/ativo', exigirSenha, async (req, res) => {
  await vistaPronta();
  await pool.query('UPDATE vista_conjuntos SET ativo=$1 WHERE id=$2', [!!(req.body || {}).ativo, parseInt(req.params.id)]);
  res.json({ ok: true });
});
app.delete('/admin/vista/conjunto/:id', exigirSenha, async (req, res) => {
  await vistaPronta();
  const id = parseInt(req.params.id);
  await pool.query('DELETE FROM vista_cartoes WHERE conjunto_id=$1', [id]);
  await pool.query('DELETE FROM vista_conjuntos WHERE id=$1', [id]);
  res.json({ ok: true });
});
// Recebe um lote: { itens: [{inscricao, identidade, nome, notas:[{rotulo,valor}], total, img (dataURL ou base64)}] }
app.post('/admin/vista/conjunto/:id/lote', exigirSenha, async (req, res) => {
  await vistaPronta();
  const id = parseInt(req.params.id);
  const itens = Array.isArray((req.body || {}).itens) ? req.body.itens : [];
  const cj = await pool.query('SELECT campo FROM vista_conjuntos WHERE id=$1', [id]);
  if (!cj.rows.length) return res.status(404).json({ erro: 'Link não encontrado.' });
  const campo = cj.rows[0].campo || 'nascimento';
  let ok = 0; const erros = [];
  for (const it of itens) {
    const insc = normInsc(it.inscricao);
    const ident = normChave(campo, campo === 'identidade' ? (it.identidade || it.chave) : (it.nascimento || it.chave));
    if (!insc || !ident) { erros.push((it.inscricao || '?') + ': sem inscrição ou ' + (campo === 'identidade' ? 'identidade' : 'data de nascimento')); continue; }
    let buf = null, mime = null;
    if (it.img) { buf = decodeB64(it.img); mime = mimeDe(buf); if (!mime) { erros.push(insc + ': imagem inválida'); continue; } }
    await pool.query(`INSERT INTO vista_cartoes (conjunto_id,inscricao,ident,nome,notas,total,img_mime,img)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (conjunto_id,inscricao) DO UPDATE SET ident=EXCLUDED.ident,
      nome=EXCLUDED.nome, notas=EXCLUDED.notas, total=EXCLUDED.total,
      img_mime=COALESCE(EXCLUDED.img_mime, vista_cartoes.img_mime), img=COALESCE(EXCLUDED.img, vista_cartoes.img)`,
      [id, insc, ident, String(it.nome || '').slice(0, 200), JSON.stringify(it.notas || []), String(it.total == null ? '' : it.total), mime, buf]);
    ok++;
  }
  res.json({ ok: true, gravados: ok, erros });
});
// Público
app.get('/api/vista/:ref', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  await vistaPronta();
  const { rows } = await pool.query('SELECT titulo, subtitulo, ativo, campo FROM vista_conjuntos WHERE ref=$1', [String(req.params.ref).toLowerCase()]);
  if (!rows.length) return res.status(404).json({ erro: 'Link não encontrado.' });
  res.json(rows[0]);
});
const _vistaTent = new Map();
app.post('/api/vista/:ref/consulta', async (req, res) => {
  if (!pool) return res.status(503).json({ erro: 'Indisponível.' });
  await vistaPronta();
  const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const agora = Date.now(); const l = (_vistaTent.get(ip) || []).filter((t) => agora - t < 3600e3);
  if (l.length >= 30) return res.status(429).json({ erro: 'Muitas tentativas sem sucesso. Aguarde 1 hora e tente novamente.' });
  const c = await pool.query('SELECT id, ativo, campo FROM vista_conjuntos WHERE ref=$1', [String(req.params.ref).toLowerCase()]);
  if (!c.rows.length) return res.status(404).json({ erro: 'Link não encontrado.' });
  if (!c.rows[0].ativo) return res.status(403).json({ erro: 'A consulta ainda não está disponível.' });
  const b = req.body || {};
  const campo = c.rows[0].campo || 'nascimento';
  const insc = normInsc(b.inscricao), ident = normChave(campo, b.chave != null ? b.chave : b.identidade);
  if (!insc || !ident) return res.status(400).json({ erro: campo === 'identidade' ? 'Informe o número de inscrição e o número da identidade.' : 'Informe o número de inscrição e a data de nascimento (DD/MM/AAAA).' });
  const { rows } = await pool.query('SELECT inscricao, nome, notas, total, img_mime, img FROM vista_cartoes WHERE conjunto_id=$1 AND inscricao=$2 AND ident=$3',
    [c.rows[0].id, insc, ident]);
  if (!rows.length) {
    l.push(agora); _vistaTent.set(ip, l);
    return res.status(404).json({ erro: campo === 'identidade' ? 'Não encontramos uma folha de respostas com esta inscrição e identidade. Confira os dados (a identidade deve ser a mesma informada na inscrição).' : 'Não encontramos uma folha de respostas com esta inscrição e data de nascimento. Confira os dados.' });
  }
  const r = rows[0];
  let notas = []; try { notas = JSON.parse(r.notas || '[]'); } catch {}
  res.json({ inscricao: r.inscricao, nome: r.nome, notas, total: r.total,
    imagem: r.img ? ('data:' + r.img_mime + ';base64,' + r.img.toString('base64')) : null });
});

app.use((err, req, res, next) => {
  console.error('erro nao tratado:', req.path, err && err.message);
  if (res.headersSent) return next(err);
  if (req.path.startsWith('/api/') || req.path.startsWith('/admin/')) {
    return res.status(500).json({ erro: 'Erro interno: ' + (err && err.message ? err.message : 'desconhecido') });
  }
  res.status(500).send('Erro interno.');
});

inicializarBanco().catch((e) => console.error('Falha banco:', e.message))
  .finally(() => app.listen(PORT, () => console.log('🚀 Seletrix na porta ' + PORT + ' | ASAAS: ' + (temAsaas ? ASAAS_BASE : 'não configurado'))));

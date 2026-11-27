import * as XLSX from 'xlsx';
import { decodeHtmlEntities } from '../utils/text';

export interface ParsedCatalogProduct {
  sku: string;
  nome: string;
  barcode?: string;
  preco_unitario: number;
  preco_box: number;
  qtd_box: number;
  unidade: string;
  multiplo_venda: number;
  estoque?: number;
  status_estoque: 'normal' | 'baixo' | 'ultimas' | 'esgotado';
  category_name?: string;
  source: 'excel' | 'html' | 'pdf';
  low_confidence?: boolean;
  has_explicit_price?: boolean;
  raw_preco_padrao?: number;
  raw_preco_tabela4?: number;
}

export async function readFileTextSmart(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const hasUtf8Bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;

  const utf8Text = new TextDecoder('utf-8').decode(buffer);
  if (hasUtf8Bom) return utf8Text;

  const declaresLatin1 = /<meta[^>]*charset\s*=\s*["']?\s*(?:iso-8859-1|windows-1252|latin1)/i.test(
    utf8Text.slice(0, 4096)
  );
  if (utf8Text.includes('\uFFFD') || declaresLatin1) {
    try {
      return new TextDecoder('windows-1252').decode(buffer);
    } catch {
      return utf8Text;
    }
  }
  return utf8Text;
}

export function parseStockQuantity(raw: string): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/\s+/g, '');
  const m = cleaned.match(/^(-?)(\d+(?:[.,]\d+)*)$/);
  if (!m) return undefined;

  const sign = m[1] === '-' ? -1 : 1;
  let numStr = m[2];

  if (numStr.includes('.') && numStr.includes(',')) {
    numStr = numStr.replace(/\./g, '').replace(',', '.');
  } else if (numStr.includes(',')) {
    if (/^\d{1,3}(,\d{3})+$/.test(numStr)) {
      numStr = numStr.replace(/,/g, '');
    } else {
      numStr = numStr.replace(',', '.');
    }
  } else if (numStr.includes('.')) {
    if (/^\d{1,3}(\.\d{3})+$/.test(numStr)) {
      numStr = numStr.replace(/\./g, '');
    }
  }

  const n = parseFloat(numStr);
  if (isNaN(n)) return undefined;
  const signed = sign * n;
  return signed <= 0 ? 0 : Math.round(signed);
}

export function parseNumber(val: any, fallback = 0): number {
  if (typeof val === 'number') return val;
  if (!val) return fallback;
  let s = String(val).trim().replace(/[^\d.,-]/g, '');
  if (s.includes('.') && s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (s.includes(',')) s = s.replace(',', '.');
  const n = parseFloat(s);
  return isNaN(n) ? fallback : n;
}

function statusFromQtd(qtd: number | undefined): 'normal' | 'baixo' | 'ultimas' | 'esgotado' {
  if (qtd === undefined) return 'normal';
  if (qtd <= 0) return 'esgotado';
  if (qtd < 10) return 'ultimas';
  return 'normal';
}

function extractQtdBoxAndMultiplo(nome: string): { qtdBox: number, multiploVenda: number } {
  const qtdBoxMatch =
    nome.match(/BX\s*C\/\s*(\d+)/i) ||
    nome.match(/CX\s*C\/\s*(\d+)/i) ||
    nome.match(/Emb\.?\s*C\/\s*(\d+)/i) ||
    nome.match(/C\/\s*(\d+)/i);
  const multiploMatch = nome.match(/!(\d+)/) || nome.match(/Variação de (\d+) Modelos/i);
  return {
    qtdBox: qtdBoxMatch ? parseInt(qtdBoxMatch[1], 10) : 1,
    multiploVenda: multiploMatch ? parseInt(multiploMatch[1], 10) : 1,
  };
}

// ---------- Excel / CSV ----------

export async function parseExcelCatalog(file: File): Promise<ParsedCatalogProduct[]> {
  const data = await file.arrayBuffer();
  const workbook = XLSX.read(data);
  const sheetName = workbook.SheetNames[0];
  const sheet = workbook.Sheets[sheetName];

  // Read as array of arrays first to find the header row at any offset
  const allRows = XLSX.utils.sheet_to_json<any[]>(sheet, { header: 1 });
  if (allRows.length === 0) return [];

  // Find the header row (the one that has columns like sku, codigo, etc.)
  let headerRowIdx = 0;
  let maxMatches = 0;

  for (let r = 0; r < Math.min(15, allRows.length); r++) {
    const row = allRows[r];
    if (!Array.isArray(row)) continue;
    
    let matches = 0;
    for (const val of row) {
      if (!val) continue;
      const s = String(val).toLowerCase();
      if (/sku|codigo|cod|ref|referencia/i.test(s)) matches++;
      if (/nome|produto|descrição|description|detalhe/i.test(s)) matches++;
      if (/preço|preco|valor|price|unitario|custo|venda|vl\./i.test(s)) matches++;
    }
    if (matches > maxMatches) {
      maxMatches = matches;
      headerRowIdx = r;
    }
  }

  const headers = (maxMatches > 0 ? allRows[headerRowIdx] : allRows[0]) || [];
  const headerKeys = headers.map((h: any) => String(h || '').trim().toLowerCase());

  const skuIdx = headerKeys.findIndex(h => /sku|codigo|cod|ref|referencia/i.test(h));
  const nomeIdx = headerKeys.findIndex(h => /nome|produto|descrição|description|detalhe/i.test(h));
  
  // Preço Unitário (e.g. Vl. Unit., Valor Unit., Unitário, Preço Unit., etc.)
  let precoIdx = headerKeys.findIndex(h => /vl\.?\s*unit|valor\s*unit|preço\s*unit|preco\s*unit|unitario|unitário/i.test(h));
  if (precoIdx === -1) {
    precoIdx = headerKeys.findIndex(h => /preço|preco|valor|price|venda|tabela\s*1/i.test(h));
  }

  // Preço Box (e.g. Vl. Box, Valor Box, Box, Tabela 4, Atacado, etc.)
  const precoBoxIdx = headerKeys.findIndex(h => /vl\.?\s*box|valor\s*box|preço\s*box|preco\s*box|box|caixa|pct|pacote|tabela\s*4|tabela4|atacado/i.test(h));

  // Quantidade (can be box quantity or stock inventory)
  const qtdIdx = headerKeys.findIndex(h => /quantidade|qtd|estoque|stock|qnt|disponivel|saldo/i.test(h));
  const unidadeIdx = headerKeys.findIndex(h => /unidade|un|tipo/i.test(h));
  const barcodeIdx = headerKeys.findIndex(h => /barcode|codigo de barras|código de barras|bar code|ean|cod\.barras|cod barras/i.test(h));
  const categoriaIdx = headerKeys.findIndex(h => /categoria|category|grupo/i.test(h));

  const results: ParsedCatalogProduct[] = [];
  const startRow = maxMatches > 0 ? headerRowIdx + 1 : 1;

  for (let r = startRow; r < allRows.length; r++) {
    const row = allRows[r];
    if (!Array.isArray(row) || row.length === 0) continue;

    const rawSku = skuIdx !== -1 ? row[skuIdx] : null;
    if (!rawSku) continue;

    const sku = String(rawSku).trim().toUpperCase();
    if (!sku || sku === 'UNDEFINED' || sku === 'NULL') continue;

    const nome = nomeIdx !== -1 && row[nomeIdx] ? String(row[nomeIdx]).trim() : '';
    const { qtdBox: extractedQtdBox, multiploVenda } = extractQtdBoxAndMultiplo(nome);
    const unidade = unidadeIdx !== -1 && row[unidadeIdx] ? String(row[unidadeIdx]).trim().toUpperCase() : 'UN';
    
    let precoUnitario = precoIdx !== -1 ? parseNumber(row[precoIdx]) : 0;
    let precoBox = precoBoxIdx !== -1 ? parseNumber(row[precoBoxIdx]) : 0;
    
    let qtdBox = extractedQtdBox || 1;
    let estoque: number | undefined = undefined;

    if (qtdIdx !== -1 && row[qtdIdx] !== undefined) {
      const rawQtd = parseNumber(row[qtdIdx], 0);
      if (rawQtd > 0) {
        // Se temos preço unitário e preço box, podemos verificar se a quantidade informada é o fator de multiplicação (qtd_box)
        if (precoUnitario > 0 && precoBox > 0) {
          const ratio = precoBox / precoUnitario;
          if (Math.abs(ratio - rawQtd) < 0.5) {
            qtdBox = Math.round(rawQtd);
          } else {
            estoque = rawQtd;
          }
        } else {
          // Por padrão se for um número menor (ex: 6, 12, 24, 36) e não houver estoque explícito, tratamos como qtd_box
          if (rawQtd <= 144) {
            qtdBox = Math.round(rawQtd);
          } else {
            estoque = rawQtd;
          }
        }
      }
    }

    // Cálculos de completude de preço
    if (precoUnitario === 0 && precoBox > 0 && qtdBox > 0) {
      precoUnitario = precoBox / qtdBox;
    }
    if (precoBox === 0 && precoUnitario > 0 && qtdBox > 1) {
      precoBox = precoUnitario * qtdBox;
    }

    const vendaSomenteBox = unidade === 'BX';
    if (vendaSomenteBox && precoBox === 0 && precoUnitario > 0) {
      precoBox = precoUnitario;
      precoUnitario = precoBox / (qtdBox || 1);
    }

    results.push({
      sku,
      nome: decodeHtmlEntities(nome || `Produto ${sku}`),
      barcode: barcodeIdx !== -1 && row[barcodeIdx] ? String(row[barcodeIdx]).trim() : undefined,
      preco_unitario: precoUnitario,
      preco_box: precoBox,
      qtd_box: qtdBox,
      unidade,
      multiplo_venda: multiploVenda,
      estoque,
      status_estoque: statusFromQtd(estoque),
      category_name: categoriaIdx !== -1 && row[categoriaIdx] ? decodeHtmlEntities(String(row[categoriaIdx]).trim()) : undefined,
      source: 'excel',
    });
  }

  // Fallback to standard sheet_to_json
  if (results.length === 0) {
    const standardRows = XLSX.utils.sheet_to_json<Record<string, any>>(sheet);
    for (const sRow of standardRows) {
      const keys = Object.keys(sRow);
      const sSkuKey = keys.find(k => /sku|codigo|cod|ref|referencia/i.test(k));
      const sNomeKey = keys.find(k => /nome|produto|descrição|description|detalhe/i.test(k));
      
      let sPrecoKey = keys.find(k => /vl\.?\s*unit|valor\s*unit|preço\s*unit|preco\s*unit|unitario|unitário/i.test(k));
      if (!sPrecoKey) {
        sPrecoKey = keys.find(k => /preço|preco|valor|price|venda/i.test(k));
      }

      const sPrecoBoxKey = keys.find(k => /vl\.?\s*box|valor\s*box|preço\s*box|preco\s*box|box|caixa|pct|pacote|tabela\s*4|tabela4|atacado/i.test(k));
      const sQtdKey = keys.find(k => /quantidade|qtd|estoque|stock|qnt|disponivel/i.test(k));
      const sUnidadeKey = keys.find(k => /unidade|un|tipo/i.test(k));
      const sBarcodeKey = keys.find(k => /barcode|codigo de barras|código de barras|bar code|ean|cod\.barras|cod barras/i.test(k));
      const sCategoriaKey = keys.find(k => /categoria|category|grupo/i.test(k));

      if (!sSkuKey || !sRow[sSkuKey]) continue;
      const sku = String(sRow[sSkuKey]).trim().toUpperCase();
      const nome = sNomeKey ? String(sRow[sNomeKey]).trim() : '';
      const { qtdBox: extractedQtdBox, multiploVenda } = extractQtdBoxAndMultiplo(nome);
      const unidade = sUnidadeKey ? String(sRow[sUnidadeKey]).trim().toUpperCase() : 'UN';
      
      let precoUnitario = sPrecoKey ? parseNumber(sRow[sPrecoKey]) : 0;
      let precoBox = sPrecoBoxKey ? parseNumber(sRow[sPrecoBoxKey]) : 0;

      let qtdBox = extractedQtdBox || 1;
      let estoque: number | undefined = undefined;

      if (sQtdKey && sRow[sQtdKey] !== undefined) {
        const rawQtd = parseNumber(sRow[sQtdKey], 0);
        if (rawQtd > 0) {
          if (precoUnitario > 0 && precoBox > 0) {
            const ratio = precoBox / precoUnitario;
            if (Math.abs(ratio - rawQtd) < 0.5) {
              qtdBox = Math.round(rawQtd);
            } else {
              estoque = rawQtd;
            }
          } else {
            if (rawQtd <= 144) {
              qtdBox = Math.round(rawQtd);
            } else {
              estoque = rawQtd;
            }
          }
        }
      }

      if (precoUnitario === 0 && precoBox > 0 && qtdBox > 0) {
        precoUnitario = precoBox / qtdBox;
      }
      if (precoBox === 0 && precoUnitario > 0 && qtdBox > 1) {
        precoBox = precoUnitario * qtdBox;
      }

      if (unidade === 'BX' && precoBox === 0 && precoUnitario > 0) {
        precoBox = precoUnitario;
        precoUnitario = precoBox / (qtdBox || 1);
      }

      results.push({
        sku,
        nome: decodeHtmlEntities(nome || `Produto ${sku}`),
        barcode: sBarcodeKey ? String(sRow[sBarcodeKey]).trim() : undefined,
        preco_unitario: precoUnitario,
        preco_box: precoBox,
        qtd_box: qtdBox,
        unidade,
        multiplo_venda: multiploVenda,
        estoque,
        status_estoque: statusFromQtd(estoque),
        category_name: sCategoriaKey ? decodeHtmlEntities(String(sRow[sCategoriaKey]).trim()) : undefined,
        source: 'excel',
      });
    }
  }

  return results;
}

// ---------- HTML (formato Pluggar) ----------

const BLOCK_TAGS = new Set([
  'P', 'DIV', 'TR', 'TD', 'TH', 'LI', 'BR', 'HR',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER'
]);

function getStructuredLines(root: Element): string[] {
  const chunks: string[] = [];

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      chunks.push(node.textContent || '');
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;

    const el = node as Element;
    const tag = el.tagName.toUpperCase();
    if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return;

    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock) chunks.push('\n');
    for (let i = 0; i < el.childNodes.length; i++) {
      walk(el.childNodes[i]);
    }
    if (isBlock) chunks.push('\n');
  };

  walk(root);

  return chunks
    .join('')
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

function extractLabeledPrice(lines: string[], rowEl: Element | null, labelRegex: RegExp): number | undefined {
  // 1. Procura nos elementos do DOM (ex: <p>Padrão</p><p>R$ 12,50</p> ou <td>Padrão</td><td>R$ 12,50</td>)
  if (rowEl) {
    const candidates = Array.from(rowEl.querySelectorAll('p, td, th, div, span, strong, b, label'));
    for (const el of candidates) {
      const ownText = (el.textContent || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
      if (labelRegex.test(ownText)) {
        const inlineMoney = ownText.match(/R\$\s*([\d.,]+)/i);
        if (inlineMoney) return parseNumber(inlineMoney[1]);

        const nextEl = el.nextElementSibling;
        if (nextEl) {
          const nextText = (nextEl.textContent || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
          const nextMoney = nextText.match(/R\$\s*([\d.,]+)/i);
          if (nextMoney) return parseNumber(nextMoney[1]);
        }
      }
    }
  }

  // 2. Procura nas linhas extraídas (mesma linha ou linha imediatamente seguinte)
  for (let i = 0; i < lines.length; i++) {
    if (labelRegex.test(lines[i])) {
      const sameLine = lines[i].match(/R\$\s*([\d.,]+)/i);
      if (sameLine) return parseNumber(sameLine[1]);
      if (i + 1 < lines.length) {
        const nextLine = lines[i + 1].match(/R\$\s*([\d.,]+)/i);
        if (nextLine) return parseNumber(nextLine[1]);
      }
    }
  }

  return undefined;
}

function extractProductFromHtmlBlock(rowEl: Element | null, rawHtmlFallback?: string): ParsedCatalogProduct | null {
  let lines: string[] = [];
  if (rowEl) {
    lines = getStructuredLines(rowEl);
  } else if (rawHtmlFallback) {
    const clean = decodeHtmlEntities(
      rawHtmlFallback
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<(?:br|\/p|\/div|\/td|\/th|\/li|\/tr)[^>]*>/gi, '\n')
        .replace(/<[^>]+>/g, ' ')
    );
    lines = clean
      .replace(/\u00a0/g, ' ')
      .split('\n')
      .map(l => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean);
  }

  if (lines.length === 0) return null;
  const joinedText = lines.join('\n');

  // SKU (aceita letras, números, ponto, traço, barra e underline)
  const skuMatch =
    joinedText.match(/\bSKU\s*:\s*\n?\s*([A-Z0-9._\-\/]+)/i) ||
    joinedText.match(/\bC[oó]d(?:igo)?\s*:\s*\n?\s*([A-Z0-9._\-\/]+)/i);
  if (!skuMatch) return null;

  const sku = skuMatch[1].replace(/[.,:;]+$/, '').trim().toUpperCase();
  if (!sku || sku === 'SKU' || sku === 'UNDEFINED' || sku === 'NULL') return null;

  // Quantidade em estoque (Disponível / Estoque / Saldo, incluindo negativos e separadores de milhar)
  const qtdMatch = joinedText.match(
    /(?:Dispon[ií]vel|Estoque(?:\s+Atual)?|Saldo(?:\s+Dispon[ií]vel)?|Qtd\.?\s*Dispon[ií]vel)\s*:?\s*\n?\s*(-?\s*\d+(?:[.,]\d+)*)/i
  );
  let estoque: number | undefined = qtdMatch ? parseStockQuantity(qtdMatch[1]) : undefined;
  if (estoque === undefined && /\b(?:Indispon[ií]vel|Sem\s+estoque|Esgotado)\b/i.test(joinedText)) {
    estoque = 0;
  }

  // Código de barras
  const barcodeMatch = joinedText.match(
    /(?:Cod\.?\s*Barras?|C[oó]d\.?\s*(?:de\s*)?Barras?|EAN|GTIN)\s*:?\s*\n?\s*(\d{8,14})/i
  );

  // Unidade
  const unidadeMatch = joinedText.match(/\bUnidade\s*:?\s*\n?\s*([A-Z0-9]+)/i);
  const unidade = unidadeMatch ? unidadeMatch[1].trim().toUpperCase() : 'UN';

  // Nome do produto
  let nome = '';
  if (rowEl) {
    const nameSelectors = [
      'p.bold.font-size-14.pull-left',
      'p.pull-left.bold',
      '.product-name',
      '[class*="product-name"]',
    ];
    for (const sel of nameSelectors) {
      const el = rowEl.querySelector(sel);
      const txt = el?.textContent?.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
      if (txt && !/^(?:SKU|Cod\.?\s*Barras|Dispon[ií]vel|Unidade|R\$)/i.test(txt)) {
        nome = txt;
        break;
      }
    }

    if (!nome) {
      const links = Array.from(rowEl.querySelectorAll('a'));
      for (const a of links) {
        const txt = a.textContent?.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim() || '';
        if (
          txt.length >= 3 &&
          !/^(?:editar|excluir|remover|deletar|detalhes|ver|visualizar|alterar|ações)$/i.test(txt) &&
          !/^(?:SKU|Cod\.?\s*Barras|Dispon[ií]vel|Unidade|R\$)/i.test(txt)
        ) {
          nome = txt;
          break;
        }
      }
    }
  }

  if (!nome) {
    for (const line of lines) {
      if (
        line.length >= 3 &&
        !/^(?:SKU|C[oó]d\.?\s*Barras?|Dispon[ií]vel|Estoque|Saldo|Unidade|Padr[ãa]o|Pre[çc]o|Valor|TABELA|Custo|Atacado|R\$|\d+(?:[.,]\d+)?$)/i.test(line) &&
        !/^(?:editar|excluir|remover|detalhes|ver|visualizar|alterar)$/i.test(line)
      ) {
        nome = line;
        break;
      }
    }
  }

  nome = decodeHtmlEntities(nome.trim());

  // Preços: Padrão e TABELA 4
  let precoPadrao = extractLabeledPrice(
    lines,
    rowEl,
    /^(?:Pre[çc]o\s*|Valor\s*|Tabela\s*)?Padr[ãa]o\b/i
  );
  const precoTabela4 = extractLabeledPrice(lines, rowEl, /\bTABELA\s*4\b/i);

  // Fallback seguro para preço padrão: pega primeiro R$ que não esteja claramente em linha de Custo / outra tabela / box
  if (precoPadrao === undefined) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const moneyMatch = line.match(/R\$\s*([\d.,]+)/i);
      if (!moneyMatch) continue;
      const prevLine = i > 0 ? lines[i - 1] : '';
      const context = `${prevLine} ${line}`;
      if (/\b(?:Custo|Compra|TABELA\s*[23456]|Atacado|Box|Promo)\b/i.test(context)) continue;
      precoPadrao = parseNumber(moneyMatch[1]);
      break;
    }
  }

  const { qtdBox, multiploVenda } = extractQtdBoxAndMultiplo(nome);
  const vendaSomenteBox = unidade === 'BX';

  let precoUnitario = precoPadrao ?? 0;
  let precoBox = precoTabela4 ?? 0;

  if (vendaSomenteBox && precoPadrao !== undefined) {
    precoBox = precoPadrao;
    precoUnitario = qtdBox > 0 ? precoBox / qtdBox : precoBox;
  }

  return {
    sku,
    nome: nome || `Produto ${sku}`,
    barcode: barcodeMatch ? barcodeMatch[1].trim() : undefined,
    preco_unitario: precoUnitario,
    preco_box: precoBox,
    qtd_box: qtdBox,
    unidade,
    multiplo_venda: multiploVenda,
    estoque,
    status_estoque: statusFromQtd(estoque),
    source: 'html',
    has_explicit_price: precoPadrao !== undefined,
    raw_preco_padrao: precoPadrao,
    raw_preco_tabela4: precoTabela4,
  };
}

export function parseHtmlCatalog(html: string): ParsedCatalogProduct[] {
  const bySku = new Map<string, ParsedCatalogProduct>();

  const registerProduct = (prod: ParsedCatalogProduct | null) => {
    if (!prod) return;
    const prev = bySku.get(prod.sku);
    if (!prev) {
      bySku.set(prod.sku, prod);
      return;
    }
    // Se o SKU aparecer duplicado (ex: linha responsiva), mantém o registro mais completo
    bySku.set(prod.sku, {
      ...prev,
      nome: prev.nome.startsWith('Produto ') && !prod.nome.startsWith('Produto ') ? prod.nome : prev.nome,
      barcode: prev.barcode || prod.barcode,
      estoque: prod.estoque !== undefined ? Math.max(prev.estoque ?? 0, prod.estoque) : prev.estoque,
      status_estoque: statusFromQtd(
        prod.estoque !== undefined ? Math.max(prev.estoque ?? 0, prod.estoque) : prev.estoque
      ),
      preco_unitario: prev.has_explicit_price ? prev.preco_unitario : prod.preco_unitario,
      preco_box: prev.preco_box > 0 ? prev.preco_box : prod.preco_box,
      has_explicit_price: prev.has_explicit_price || prod.has_explicit_price,
      raw_preco_padrao: prev.raw_preco_padrao ?? prod.raw_preco_padrao,
      raw_preco_tabela4: prev.raw_preco_tabela4 ?? prod.raw_preco_tabela4,
    });
  };

  if (typeof DOMParser !== 'undefined') {
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(html, 'text/html');

      const allTrs = Array.from(doc.querySelectorAll('tr'));
      const skuPattern = /\b(?:SKU|C[oó]d(?:igo)?)\s*:/i;

      // Seleciona apenas <tr> folha que contenham SKU (evita <tr> container que engloba sub-tabelas)
      const productTrs = allTrs.filter(tr => {
        const txt = tr.textContent || '';
        if (!skuPattern.test(txt)) return false;
        const nestedTrWithSku = Array.from(tr.querySelectorAll('tr')).some(
          child => child !== tr && skuPattern.test(child.textContent || '')
        );
        return !nestedTrWithSku;
      });

      if (productTrs.length > 0) {
        for (const tr of productTrs) {
          // Suporte a DataTables responsivo: se a próxima <tr> for .child sem SKU, anexa seu conteúdo temporariamente
          const next = tr.nextElementSibling;
          let targetEl: Element = tr;
          if (
            next &&
            next.tagName.toUpperCase() === 'TR' &&
            next.classList.contains('child') &&
            !skuPattern.test(next.textContent || '')
          ) {
            const wrapper = doc.createElement('div');
            wrapper.appendChild(tr.cloneNode(true));
            wrapper.appendChild(next.cloneNode(true));
            targetEl = wrapper;
          }
          registerProduct(extractProductFromHtmlBlock(targetEl));
        }
      }

      // Fallback para layouts baseados em cards/divs (sem <tr>)
      if (bySku.size === 0) {
        const candidateContainers = Array.from(doc.querySelectorAll('div, li, article, section')).filter(el => {
          const txt = el.textContent || '';
          if (!/\bSKU\s*:/i.test(txt)) return false;
          const skuCount = (txt.match(/\bSKU\s*:/gi) || []).length;
          return skuCount === 1;
        });

        for (const el of candidateContainers) {
          // Ignora elementos pais que contêm um filho também candidato (pega o menor container completo)
          const hasPrice = /R\$\s*[\d.,]+/i.test(el.textContent || '') || /Dispon[ií]vel\s*:/i.test(el.textContent || '');
          if (!hasPrice) continue;
          const childHasSame = Array.from(el.children).some(
            c =>
              /\bSKU\s*:/i.test(c.textContent || '') &&
              (/R\$\s*[\d.,]+/i.test(c.textContent || '') || /Dispon[ií]vel\s*:/i.test(c.textContent || ''))
          );
          if (!childHasSame) {
            registerProduct(extractProductFromHtmlBlock(el));
          }
        }
      }
    } catch (err) {
      console.warn('DOMParser falhou ao ler HTML, usando fallback regex:', err);
    }
  }

  // Fallback final por split de <tr> caso DOMParser não tenha capturado nada
  if (bySku.size === 0) {
    const blocks = html.split(/<tr[^>]*>/i);
    for (const block of blocks) {
      if (!/\bSKU\s*:/i.test(block)) continue;
      registerProduct(extractProductFromHtmlBlock(null, block));
    }
  }

  return Array.from(bySku.values());
}

// ---------- PDF (texto bruto, sem IA) ----------

async function getPdfPagesLines(file: File): Promise<string[][]> {
  const pdfjsLib = await import('pdfjs-dist');
  pdfjsLib.GlobalWorkerOptions.workerSrc = `https://unpkg.com/pdfjs-dist@${pdfjsLib.version}/build/pdf.worker.min.mjs`;

  const buffer = await file.arrayBuffer();
  const doc = await pdfjsLib.getDocument({ data: buffer }).promise;
  const pagesLines: string[][] = [];

  for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
    const page = await doc.getPage(pageNum);
    const content = await page.getTextContent();
    
    // Filtra e mapeia os itens do PDF
    const items = (content.items as any[])
      .filter(item => 'str' in item && item.str.trim())
      .map(item => ({
        x: item.transform[4],
        y: item.transform[5],
        str: item.str
      }));

    // Agrupa itens em linhas físicas considerando uma tolerância vertical (ex: 5 pixels)
    const tolerance = 5;
    const linesWithY: { y: number, items: { x: number, str: string }[] }[] = [];

    for (const item of items) {
      let foundLine = linesWithY.find(l => Math.abs(l.y - item.y) <= tolerance);
      if (foundLine) {
        foundLine.items.push({ x: item.x, str: item.str });
      } else {
        linesWithY.push({
          y: item.y,
          items: [{ x: item.x, str: item.str }]
        });
      }
    }

    // Ordena as linhas de cima para baixo (y descendente)
    linesWithY.sort((a, b) => b.y - a.y);

    const pageLines: string[] = [];
    // Para cada linha, ordena da esquerda para a direita (x ascendente) e une o texto
    for (const lineObj of linesWithY) {
      const lineText = lineObj.items
        .sort((a, b) => a.x - b.x)
        .map(r => r.str)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (lineText) pageLines.push(lineText);
    }
    pagesLines.push(pageLines);
  }

  return pagesLines;
}

function parseLinesIntoProducts(lines: string[]): ParsedCatalogProduct[] {
  const priceRe = /R\$\s*([\d.,]+)/;
  const skuRe = /(?:SKU|C[OÓ]D(?:IGO)?|REF(?:ER[EÊ]NCIA)?)(?!\.?\s*(?:DE\s*)?BARRAS)[\s:.\-]{0,3}([A-Z0-9][A-Z0-9\-.\/]{1,19})/i;
  const barcodeRe = /(?:EAN|GTIN|C[OÓ]D\.?\s*(?:DE\s*)?BARRAS?)[\s:.\-]{0,3}(\d{8,14})/i;

  const results: ParsedCatalogProduct[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    const skuMatch = lines[i].match(skuRe);
    if (!skuMatch) continue;

    const sku = skuMatch[1].trim().toUpperCase();
    if (seen.has(sku)) continue;

    // janela centrada no SKU (o preço/barcode geralmente vêm logo depois; o nome, logo antes).
    // Busca primeiro nas linhas seguintes ao SKU pra não pegar o preço do produto anterior.
    const windowLines = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 4));
    const afterText = lines.slice(i, Math.min(lines.length, i + 4)).join(' | ');
    const beforeText = lines.slice(Math.max(0, i - 2), i).join(' | ');
    const priceMatch = afterText.match(priceRe) || beforeText.match(priceRe);
    if (!priceMatch) continue; // sem preço próximo, não dá pra confiar que é um produto

    const barcodeMatch = afterText.match(barcodeRe) || beforeText.match(barcodeRe);

    // nome: prioriza a linha imediatamente anterior ao SKU (padrão mais comum);
    // se ela também for código/preço/barcode, usa a linha mais longa da janela
    let nome = '';
    const prevLine = lines[i - 1];
    if (prevLine && !priceRe.test(prevLine) && !skuRe.test(prevLine) && !barcodeRe.test(prevLine)) {
      nome = prevLine.trim();
    } else {
      for (const l of windowLines) {
        if (priceRe.test(l) || skuRe.test(l) || barcodeRe.test(l)) continue;
        if (l.length > nome.length) nome = l;
      }
    }

    seen.add(sku);
    results.push({
      sku,
      nome: decodeHtmlEntities(nome || `Produto ${sku}`),
      barcode: barcodeMatch ? barcodeMatch[1] : undefined,
      preco_unitario: parseNumber(priceMatch[1]),
      preco_box: 0,
      qtd_box: 1,
      unidade: 'UN',
      multiplo_venda: 1,
      status_estoque: 'normal',
      source: 'pdf',
      low_confidence: true,
    });
  }

  return results;
}

// Fallback heurístico inteligente para PDFs de tabelas sem rótulos explícitos (ex: "Código / SKU / Ref")
function parseLinesHeuristically(lines: string[]): ParsedCatalogProduct[] {
  const results: ParsedCatalogProduct[] = [];
  const seen = new Set<string>();

  const stopWords = new Set([
    'BOX', 'PCT', 'UNI', 'UND', 'UN', 'PAG', 'FOLHA', 'R$', 'VALOR', 'TOTAL', 
    'PRECO', 'PREÇO', 'C/12', 'CX', 'TABELA', 'CATALOGO', 'CATÁLOGO', 'PÁGINA',
    'PAGINA', 'TELEFONE', 'CONTATO', 'VIVAI', 'JB', 'COSMETICOS', 'COSMÉTICOS',
    'EMPRESA', 'CLIENTE', 'PEDIDO', 'DATA', 'VENDEDOR', 'MARCA', 'COD', 'REF',
    'SKU', 'EAN', 'DUN', 'S/D', 'QTD', 'QUANTIDADE', 'ESTOQUE', 'DISPONIVEL',
    'VENCIMENTO', 'LOTE', 'ATIVO', 'INATIVO', 'PRODUTO', 'DESCRICAO', 'NOME'
  ]);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;

    // Busca o preço na linha (suporta R$ opcional, formatos 12,90 ou 12.90)
    const priceMatch = line.match(/(?:R\$\s*)?(\b\d{1,4}[,.]\d{2}\b)/i) || line.match(/R\$\s*([\d.,]+)/i);
    if (!priceMatch) continue;

    const priceVal = parseNumber(priceMatch[1]);
    if (priceVal <= 0 || priceVal > 10000) continue; // preços irreais ou zero são ignorados

    const tokens = line.split(/\s+/);
    if (tokens.length < 3) continue;

    const priceTokenStr = priceMatch[0];
    const priceValStr = priceMatch[1];

    let bestSku = '';
    let bestSkuIdx = -1;
    let maxScore = -1;

    for (let j = 0; j < tokens.length; j++) {
      const token = tokens[j];
      const tokenUpper = token.toUpperCase().trim();
      const tokenClean = tokenUpper.replace(/[:.\-]/g, '');

      // Ignora tokens que são o preço encontrado
      if (token === priceTokenStr || token.includes(priceValStr)) continue;
      if (tokenUpper === 'R$' || tokenUpper === '$') continue;

      // Ignora datas (ex: 15/10/2026)
      if (/^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(token)) continue;

      // Ignora palavras comuns ou stopWords
      if (stopWords.has(tokenClean) || tokenClean.length < 3 || tokenClean.length > 20) continue;

      // Só aceita tokens com caracteres alfanuméricos válidos para SKU
      if (!/^[A-Z0-9\-./]+$/i.test(token)) continue;

      // Calcula pontuação para este token ser o SKU
      let score = 0;

      // 1. Sequência com pontos (ex: 40.10.12) -> Excelente candidato a SKU
      if (/\b\d{1,4}(?:\.\d{1,4}){2,3}\b/.test(token)) {
        score += 100;
      }
      // 2. Mistura de letras e números (ex: JB102, H-23) -> Excelente candidato a SKU
      else if (/[A-Z]/i.test(token) && /[0-9]/.test(token)) {
        score += 80;
      }
      // 3. Contém hífens ou barras e não é data -> Ótimo SKU
      else if (/[-\/]/.test(token)) {
        score += 60;
      }
      // 4. É puramente numérico e tem entre 4 e 10 dígitos -> Bom SKU
      else if (/^\d{4,10}$/.test(token)) {
        score += 50;
      }
      // 5. É puramente numérico e tem 3 dígitos -> SKU razoável
      else if (/^\d{3}$/.test(token)) {
        score += 30;
      }
      // 6. É puramente de texto com 3 a 6 caracteres -> Candidato fraco (pode ser parte do nome, ex: BATOM)
      else if (/^[A-Z]{3,6}$/i.test(token)) {
        score += 10;
      }

      if (score > maxScore) {
        maxScore = score;
        bestSku = token.toUpperCase().trim();
        bestSkuIdx = j;
      }
    }

    // Só aceitamos SKUs com pontuação mínima de 30 para evitar confundir palavras do nome do produto com SKU
    if (!bestSku || maxScore < 30) continue;
    if (seen.has(bestSku)) continue;

    // Extrai o nome limpando as informações do SKU, do Preço, etc.
    const cleanTokens = tokens.filter((t, idx) => {
      if (idx === bestSkuIdx) return false;
      if (t === priceTokenStr || t.includes(priceValStr)) return false;
      if (t.toUpperCase() === 'R$') return false;
      
      const upper = t.toUpperCase().replace(/[.:]/g, '');
      if (['UN', 'UND', 'UNID', 'PC', 'PÇ', 'PÇA', 'CX', 'CAIXA', 'KIT', 'PCT', 'PACOTE'].includes(upper)) return false;
      return true;
    });

    const nome = cleanTokens.join(' ').trim();
    if (!nome || nome.length < 3) continue;

    seen.add(bestSku);
    results.push({
      sku: bestSku,
      nome: decodeHtmlEntities(nome),
      preco_unitario: priceVal,
      preco_box: 0,
      qtd_box: 1,
      unidade: 'UN',
      multiplo_venda: 1,
      status_estoque: 'normal',
      source: 'pdf',
      low_confidence: true,
    });
  }

  return results;
}

export async function parsePdfCatalog(file: File): Promise<ParsedCatalogProduct[]> {
  const pagesLines = await getPdfPagesLines(file);
  const results: ParsedCatalogProduct[] = [];
  const seen = new Set<string>();

  const stopWords = new Set([
    'BOX', 'PCT', 'UNI', 'UND', 'UN', 'PAG', 'FOLHA', 'R$', 'VALOR', 'TOTAL', 
    'PRECO', 'PREÇO', 'C/12', 'CX', 'TABELA', 'CATALOGO', 'CATÁLOGO', 'PÁGINA',
    'PAGINA', 'TELEFONE', 'CONTATO', 'VIVAI', 'JB', 'COSMETICOS', 'COSMÉTICOS',
    'EMPRESA', 'CLIENTE', 'PEDIDO', 'DATA', 'VENDEDOR', 'MARCA', 'COD', 'REF',
    'SKU', 'EAN', 'DUN', 'S/D'
  ]);

  for (let pIdx = 0; pIdx < pagesLines.length; pIdx++) {
    const pageL = pagesLines[pIdx];
    const pageText = pageL.join(' ');

    // Verifica se esta página específica se comporta como uma página de catálogo (fotos com BOX/PCT e UNI)
    const hasBoxOrPct = /(?:BOX|PCT)\s*:?\s*(?:R\$\s*)?[\d.,]+/i.test(pageText);
    const hasUni = /UNI\s*:?\s*(?:R\$\s*)?[\d.,]+/i.test(pageText);
    const hasSkuCandidate = /\b\d{1,4}(?:\.\d{1,4}){2,3}\b/.test(pageText) || /\b[A-Z0-9-]{3,12}\b/i.test(pageText);

    if ((hasBoxOrPct || hasUni) && hasSkuCandidate) {
      // --- PROCESSAMENTO COMO PÁGINA DE CATÁLOGO ---
      let sku = '';
      
      // 1. Procurar por rótulos explícitos primeiro
      const labelMatch = pageText.match(/(?:SKU|C[OÓ]D(?:IGO)?|REF(?:ER[EÊ]NCIA)?)\s*[:.\-]?\s*([A-Z0-9-]{3,12})/i);
      if (labelMatch) {
        sku = labelMatch[1].trim().toUpperCase();
      } else {
        // 2. Procurar por formato com pontos (ex: 10.20.30)
        const dottedMatches = pageText.match(/\b\d{1,4}(?:\.\d{1,4}){2,3}\b/g) || [];
        for (const cand of dottedMatches) {
          if (!/^\d{2}\.\d{2}\.\d{4}$/.test(cand)) { // ignora datas comuns
            sku = cand.trim().toUpperCase();
            break;
          }
        }
        // 3. Heurística: primeiro token de linha que se parece com código
        if (!sku) {
          for (const l of pageL) {
            const firstToken = l.split(/\s+/)[0];
            if (firstToken && /^[A-Z0-9-]{3,12}$/i.test(firstToken)) {
              const upper = firstToken.toUpperCase().replace(/[:.\-]/g, '');
              if (!stopWords.has(upper) && !/^\d{1,4},\d{2}$/.test(firstToken)) {
                sku = firstToken.toUpperCase().trim();
                break;
              }
            }
          }
        }
      }

      if (sku && !seen.has(sku)) {
        seen.add(sku);

        // Preço de BOX / PCT (suporta dois pontos opcionais e cifra de R$)
        const bpMatch = pageText.match(/(?:BOX|PCT)\s*:?\s*(?:R\$\s*)?([\d.,]+)/i);
        const boxPrice = bpMatch ? parseNumber(bpMatch[1]) : 0;

        // Preço UNI (suporta dois pontos opcionais e cifra de R$)
        const upMatch = pageText.match(/UNI\s*:?\s*(?:R\$\s*)?([\d.,]+)/i);
        const unitPrice = upMatch ? parseNumber(upMatch[1]) : 0;

        // Quantidade no BOX (ex: "BOX C/12", "C/24", etc.)
        const bqMatch = pageText.match(/(?:BOX|PCT|C)\s*\/(\d+)/i) || pageText.match(/(?:BOX|PCT)\s+C\/(\d+)/i) || pageText.match(/C\/(\d+)/i);
        const boxQty = bqMatch ? parseInt(bqMatch[1]) : 12;

        let finalUnitPrice = unitPrice;
        let finalBoxPrice = boxPrice;
        if (finalUnitPrice === 0 && finalBoxPrice > 0 && boxQty > 0) {
          finalUnitPrice = finalBoxPrice / boxQty;
        }
        if (finalBoxPrice === 0 && finalUnitPrice > 0 && boxQty > 0) {
          finalBoxPrice = finalUnitPrice * boxQty;
        }

        // Nome do produto da página
        let nome = '';
        if (pageL.length > 1) {
          const cleanLines = pageL.filter(l => 
            !l.includes(sku) && 
            !/(?:BOX|PCT|UNI)\s*:?/i.test(l) && 
            !/(?:BOX|PCT|C)\s*\/(\d+)/i.test(l) &&
            !/BOX\s+C/i.test(l) &&
            !/PCT\s+C/i.test(l) &&
            !/^\d{2}\.\d{2}\.\d{4}$/.test(l)
          );
          if (cleanLines.length > 0) {
            nome = cleanLines[0];
            if (cleanLines.length > 1 && cleanLines[1].length > nome.length && cleanLines[1].length < 50) {
              nome = cleanLines[1];
            }
          }
        }
        if (!nome) nome = `Produto ${sku}`;

        nome = decodeHtmlEntities(nome.trim());

        results.push({
          sku,
          nome,
          preco_unitario: finalUnitPrice,
          preco_box: finalBoxPrice,
          qtd_box: boxQty,
          unidade: 'UN',
          multiplo_venda: 1,
          status_estoque: 'normal',
          source: 'pdf',
          low_confidence: false,
        });
        continue; // processamento concluído para esta página
      }
    }

    // --- SE NÃO FOR PÁGINA DE CATÁLOGO OU NÃO CONSEGUIU SKU, TENTA PROCESSAR COMO LINHAS DE TABELA ---
    // Tenta primeiro o parser de linha tradicional para esta página
    const pageTraditional = parseLinesIntoProducts(pageL);
    if (pageTraditional.length > 0) {
      for (const prod of pageTraditional) {
        if (!seen.has(prod.sku)) {
          seen.add(prod.sku);
          results.push(prod);
        }
      }
    } else {
      // Se não obteve nada, tenta o heurístico de tabela para as linhas desta página
      const pageHeuristic = parseLinesHeuristically(pageL);
      for (const prod of pageHeuristic) {
        if (!seen.has(prod.sku)) {
          seen.add(prod.sku);
          results.push(prod);
        }
      }
    }
  }

  return results;
}

// ---------- Roteador por tipo de arquivo ----------

export async function parseCatalogFile(file: File): Promise<ParsedCatalogProduct[]> {
  const name = file.name.toLowerCase();
  if (name.endsWith('.xlsx') || name.endsWith('.xls') || name.endsWith('.csv')) {
    return parseExcelCatalog(file);
  }
  if (name.endsWith('.html') || name.endsWith('.htm')) {
    const text = await readFileTextSmart(file);
    return parseHtmlCatalog(text);
  }
  if (name.endsWith('.pdf')) {
    return parsePdfCatalog(file);
  }
  throw new Error(`Formato de arquivo não suportado para leitura sem IA: ${file.name}`);
}

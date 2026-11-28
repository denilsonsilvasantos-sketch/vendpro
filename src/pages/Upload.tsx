import React, { useState, useRef, useEffect } from 'react';
import { Upload, FileText, CheckCircle2, AlertCircle, Loader2, Image as ImageIcon, Trash2, Send, AlertTriangle, RefreshCw, ChevronDown, Sparkles, Database, Zap, Download, Printer } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { supabase } from '../integrations/supabaseClient';
import { parseCatalogFile, parseHtmlCatalog, parseStockQuantity, readFileTextSmart, ParsedCatalogProduct } from '../services/catalogParser';
import { fetchAllProductsPaged } from '../services/productService';
import { Brand, Product } from '../types';
import * as XLSX from 'xlsx';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';

type CatalogType = 'weekly' | 'replenishment';
type UploadMode = 'catalog' | 'stock';

export default function UploadPage({ companyId, onRefresh }: { companyId: string | null, onRefresh?: () => void }) {
  const [uploadMode, setUploadMode] = useState<UploadMode>('catalog');
  const [isUploading, setIsUploading] = useState(false);
  const [status, setStatus] = useState<{ type: 'success' | 'error' | 'info' | 'warning', message: string } | null>(null);
  const [progress, setProgress] = useState(0);
  const [catalogType, setCatalogType] = useState<CatalogType>('weekly');
  const [selectedBrandId, setSelectedBrandId] = useState<string | null>(null);
  const [useCatalogNameAsCategory, setUseCatalogNameAsCategory] = useState(true);
  const [brands, setBrands] = useState<Brand[]>([]);
  const [uploadedFiles, setUploadedFiles] = useState<{ file: File }[]>([]);
  const [missingProducts, setMissingProducts] = useState<Product[]>([]);
  const [showMissingAlert, setShowMissingAlert] = useState(false);
  const [priceChanges, setPriceChanges] = useState<{ sku: string, old: number, new: number }[]>([]);
  const [showPriceAlert, setShowPriceAlert] = useState(false);
  const [unregisteredSkus, setUnregisteredSkus] = useState<{ sku: string, qtd: number }[]>([]);
  const [showUnregisteredAlert, setShowUnregisteredAlert] = useState(false);
  const [outOfStockSkus, setOutOfStockSkus] = useState<{ sku: string, nome: string }[]>([]);
  const [lastUnitsSkus, setLastUnitsSkus] = useState<{ sku: string, nome: string }[]>([]);
  const [failedUploadItems, setFailedUploadItems] = useState<{ sku: string, nome?: string, reason: string }[]>([]);
  const [showSyncReport, setShowSyncReport] = useState(false);
  const [stockWipeConfirm, setStockWipeConfirm] = useState<{
    fileCount: number;
    activeCount: number;
    outOfStockCount: number;
    onKeepExisting: () => Promise<void>;
    onZeroMissing: () => Promise<void>;
  } | null>(null);
  const [showResetConfirm, setShowResetConfirm] = useState(false);
  const [isResetting, setIsResetting] = useState(false);
  const [selectedCatalogBrands, setSelectedCatalogBrands] = useState<string[]>([]);
  const [selectedCatalogCategories, setSelectedCatalogCategories] = useState<string[]>([]);
  const [availableCategories, setAvailableCategories] = useState<any[]>([]);
  const [includeOutOfStock, setIncludeOutOfStock] = useState(false);
  const [includeLastUnits, setIncludeLastUnits] = useState(true);
  const [onlyNew, setOnlyNew] = useState(false);
  const [onlyBackInStock, setOnlyBackInStock] = useState(false);
  const [isGeneratingPdf, setIsGeneratingPdf] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    async function fetchCatalogCategories() {
      if (!supabase || selectedCatalogBrands.length === 0) {
        setAvailableCategories([]);
        setSelectedCatalogCategories([]);
        return;
      }
      const { data } = await supabase
        .from('categories')
        .select('id, nome, brand_id')
        .in('brand_id', selectedCatalogBrands)
        .order('nome');
      setAvailableCategories(data || []);
    }
    fetchCatalogCategories();
  }, [selectedCatalogBrands]);

  useEffect(() => {
    async function fetchBrands() {
      if (!supabase || companyId === null) return;
      const { data } = await supabase.from('brands').select('*').eq('company_id', companyId).order('name');
      const sorted = (data || []).sort((a, b) => (a.order_index || 0) - (b.order_index || 0));
      setBrands(sorted);
      if (sorted.length > 0) setSelectedBrandId(sorted[0].id);
    }
    fetchBrands();
  }, [companyId]);

  const parseNumber = (val: any, fallback = 0): number => {
    if (typeof val === 'number') return val;
    if (!val) return fallback;
    let s = String(val).trim().replace(/[^\d.,-]/g, '');
    if (s.includes('.') && s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
    else if (s.includes(',')) s = s.replace(',', '.');
    const n = parseFloat(s);
    return isNaN(n) ? fallback : n;
  };

  const handleFileSelect = async (event: React.ChangeEvent<HTMLInputElement> | React.DragEvent) => {
    let files: FileList | null = null;
    if ('files' in event.target && event.target.files) {
      files = event.target.files;
    } else if ('dataTransfer' in event && event.dataTransfer.files) {
      files = event.dataTransfer.files;
    }

    if (!files || files.length === 0) return;
    const allowedExt = uploadMode === 'stock'
      ? ['.xlsx', '.xls', '.html', '.htm']
      : ['.xlsx', '.xls', '.csv', '.html', '.htm', '.pdf'];
    const newFiles: { file: File }[] = [];
    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const fileName = file.name.toLowerCase();
      if (!allowedExt.some(ext => fileName.endsWith(ext))) {
        alert(`${file.name} não é um formato suportado. Aceito: ${allowedExt.join(', ')}`);
        continue;
      }
      newFiles.push({ file });
    }
    setUploadedFiles(prev => [...prev, ...newFiles]);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (!isUploading) setIsDragging(true);
  };

  const handleDragLeave = () => {
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (!isUploading) handleFileSelect(e);
  };

  const removeFile = (index: number) => setUploadedFiles(prev => prev.filter((_, i) => i !== index));

  const processStockSync = async () => {
    if (!companyId || !selectedBrandId || uploadedFiles.length === 0 || !supabase) {
      setStatus({ type: 'error', message: 'Selecione uma marca e adicione o arquivo primeiro.' });
      return;
    }
    setIsUploading(true);
    setStatus({ type: 'info', message: 'Sincronizando estoque...' });
    setProgress(0);
    try {
      let authUser = null;
      try {
        const { data: { user } } = await supabase.auth.getUser();
        authUser = user;
      } catch (err) {
        const { data: { session } } = await supabase.auth.getSession();
        authUser = session?.user || null;
      }

      if (authUser) {
        console.log('Sincronização de estoque iniciada por:', authUser.email, 'para empresa:', companyId);
        const { data: profile } = await supabase.from('profiles').select('*').eq('id', authUser.id).maybeSingle();
        if (profile && profile.company_id !== companyId) {
          console.warn('AVISO: O company_id do perfil não coincide com o companyId do componente!');
        }
      } else {
        console.log('Sincronização de estoque iniciada (sem sessão Auth) para empresa:', companyId);
      }

      const file = uploadedFiles[0].file;
      const fileName = file.name.toLowerCase();
      const syncMap = new Map<string, {
        sku: string;
        barcode?: string;
        qtd: number;
        hasExplicitStock: boolean;
        nome?: string;
        precoPadrao?: number;
        precoTabela4?: number;
        unidade: string;
        qtdBox: number;
        multiploVenda: number;
      }>();

      if (fileName.endsWith('.html') || fileName.endsWith('.htm')) {
        const text = await readFileTextSmart(file);
        const parsedHtml = parseHtmlCatalog(text);
        for (const p of parsedHtml) {
          const sku = p.sku.toUpperCase().trim();
          if (!sku) continue;
          syncMap.set(sku, {
            sku,
            barcode: p.barcode,
            qtd: p.estoque !== undefined ? p.estoque : 0,
            hasExplicitStock: p.estoque !== undefined,
            nome: p.nome,
            precoPadrao: p.raw_preco_padrao !== undefined ? p.raw_preco_padrao : (p.has_explicit_price ? p.preco_unitario : undefined),
            precoTabela4: p.raw_preco_tabela4,
            unidade: p.unidade || 'UN',
            qtdBox: p.qtd_box || 1,
            multiploVenda: p.multiplo_venda || 1,
          });
        }
      } else {
        const data = await file.arrayBuffer();
        const workbook = XLSX.read(data);
        const jsonData = XLSX.utils.sheet_to_json(workbook.Sheets[workbook.SheetNames[0]]);
        jsonData.forEach((row: any) => {
          const skuKey = Object.keys(row).find(k => /sku|codigo|cod|ref|referencia/i.test(k));
          const qtdKey = Object.keys(row).find(k => /quantidade|qtd|estoque|stock|qnt|disponivel|saldo/i.test(k));
          const nomeKey = Object.keys(row).find(k => /nome|produto|descrição|description/i.test(k));
          const precoKey = Object.keys(row).find(k => /preço|preco|valor|price|unitario|padrao/i.test(k));
          const precoBoxKey = Object.keys(row).find(k => /box|tabela 4|tabela4/i.test(k));
          const unidadeKey = Object.keys(row).find(k => /unidade|un|tipo/i.test(k));
          const barcodeKey = Object.keys(row).find(k => /barcode|codigo de barras|código de barras|bar code|ean|cod\.barras|cod barras/i.test(k));

          if (skuKey && row[skuKey] !== undefined && row[skuKey] !== null) {
            const sku = String(row[skuKey]).trim().toUpperCase();
            if (!sku || sku === 'UNDEFINED' || sku === 'NULL') return;

            let barcode = barcodeKey && row[barcodeKey] ? String(row[barcodeKey]).trim() : undefined;
            if (barcode && /cod\.barras:|cod barras:/i.test(barcode)) {
              barcode = barcode.replace(/cod\.barras:|cod barras:/i, '').trim();
            }

            const nome = nomeKey && row[nomeKey] ? String(row[nomeKey]).trim() : '';
            const qtdBoxMatch =
              nome.match(/BX\s*C\/\s*(\d+)/i) ||
              nome.match(/CX\s*C\/\s*(\d+)/i) ||
              nome.match(/Emb\.?\s*C\/\s*(\d+)/i) ||
              nome.match(/C\/\s*(\d+)/i);
            const multiploMatch = nome.match(/!(\d+)/) || nome.match(/Variação de (\d+) Modelos/i);
            const multiploVenda = multiploMatch ? parseInt(multiploMatch[1], 10) : 1;

            let parsedQtd = 0;
            const hasExplicitStock = Boolean(qtdKey && row[qtdKey] !== undefined && row[qtdKey] !== '');
            if (hasExplicitStock && qtdKey) {
              const rawCell = row[qtdKey];
              if (typeof rawCell === 'number') {
                parsedQtd = rawCell <= 0 ? 0 : Math.round(rawCell);
              } else {
                const parsedStr = parseStockQuantity(String(rawCell));
                parsedQtd = parsedStr !== undefined ? parsedStr : Math.max(0, Math.round(parseNumber(rawCell, 0)));
              }
            }

            const prev = syncMap.get(sku);
            syncMap.set(sku, {
              sku,
              barcode: barcode || prev?.barcode,
              qtd: prev ? Math.max(prev.qtd, parsedQtd) : parsedQtd,
              hasExplicitStock: hasExplicitStock || Boolean(prev?.hasExplicitStock),
              nome: nome || prev?.nome,
              precoPadrao: precoKey ? parseNumber(row[precoKey]) : prev?.precoPadrao,
              precoTabela4: precoBoxKey ? parseNumber(row[precoBoxKey]) : prev?.precoTabela4,
              unidade: unidadeKey ? String(row[unidadeKey]).trim().toUpperCase() : (prev?.unidade || 'UN'),
              qtdBox: qtdBoxMatch ? parseInt(qtdBoxMatch[1], 10) : (prev?.qtdBox || 1),
              multiploVenda: multiploVenda > 1 ? multiploVenda : (prev?.multiploVenda || 1),
            });
          }
        });
      }

      const syncData = Array.from(syncMap.values());
      if (syncData.length === 0) throw new Error('Não foi possível identificar produtos no arquivo.');

      // Busca TODOS os produtos existentes da marca de forma paginada (evita limite de 1000 linhas do Supabase)
      const { data: existingProducts, error: fetchError } = await fetchAllProductsPaged(companyId, {
        brandId: selectedBrandId,
        select: 'id, sku, nome, status_estoque, estoque, preco_unitario, preco_box, venda_somente_box, has_box_discount, is_last_units, qtd_box, multiplo_venda, barcode',
      });
      if (fetchError || !existingProducts) {
        throw new Error(`Erro ao buscar produtos: ${fetchError?.message || 'falha desconhecida'}`);
      }

      const existingMap = new Map<string, any>();
      const existingNoDotsMap = new Map<string, any>();
      for (const p of existingProducts) {
        const skuClean = p.sku.toUpperCase().trim();
        existingMap.set(skuClean, p);
        const skuNoDots = skuClean.replace(/\./g, '');
        if (!existingNoDotsMap.has(skuNoDots)) {
          existingNoDotsMap.set(skuNoDots, p);
        }
      }

      const matchedUpdatesMap = new Map<string, any>();
      const matchedExistingIds = new Set<string>();
      const unregistered: { sku: string, qtd: number }[] = [];
      const newProductsToInsert: any[] = [];
      const newOutOfStock: { sku: string, nome: string }[] = [];
      const newLastUnits: { sku: string, nome: string }[] = [];

      for (const d of syncData) {
        const skuClean = d.sku.toUpperCase().trim();
        const skuNoDots = skuClean.replace(/\./g, '');
        const existing = existingMap.get(skuClean) || existingNoDotsMap.get(skuNoDots);

        if (existing) {
          matchedExistingIds.add(existing.id);

          const effectiveQtd = d.hasExplicitStock ? d.qtd : (existing.estoque ?? 0);
          const newStatus = effectiveQtd <= 0 ? 'esgotado' : effectiveQtd < 10 ? 'ultimas' : 'normal';
          const isLastUnits = effectiveQtd > 0 && effectiveQtd < 10;

          const nameChanged = Boolean(d.nome && !d.nome.startsWith('Produto ') && d.nome !== existing.nome);
          const effectiveQtdBox = (existing.qtd_box && existing.qtd_box > 1) ? existing.qtd_box : (d.qtdBox || existing.qtd_box || 1);
          const effectiveMultiplo = (existing.multiplo_venda && existing.multiplo_venda > 1)
            ? existing.multiplo_venda
            : ((d.multiploVenda && d.multiploVenda > 1) ? d.multiploVenda : (existing.multiplo_venda || 1));

          // Lógica de Preço e Flags
          let precoUnitario = d.precoPadrao;
          let precoBox = d.precoTabela4 !== undefined ? d.precoTabela4 : existing.preco_box;
          const vendaSomenteBox = d.unidade === 'BX';
          const hasBoxDiscount = d.precoTabela4 !== undefined &&
                               d.unidade === 'UN' &&
                               d.precoTabela4 > 0 &&
                               Math.abs(d.precoTabela4 - (precoUnitario || 0)) > 0.01;

          // Se for venda somente box, o preço padrão do arquivo é o preço do box
          if (vendaSomenteBox && d.precoPadrao !== undefined) {
            precoBox = d.precoPadrao;
            precoUnitario = precoBox / (effectiveQtdBox || 1);
          }

          const priceChanged = (precoUnitario !== undefined && Math.abs(precoUnitario - (existing.preco_unitario || 0)) > 0.001) ||
                               (precoBox !== undefined && Math.abs(precoBox - (existing.preco_box || 0)) > 0.001);

          const flagsChanged = vendaSomenteBox !== existing.venda_somente_box ||
                               hasBoxDiscount !== existing.has_box_discount ||
                               isLastUnits !== existing.is_last_units ||
                               effectiveQtdBox !== (existing.qtd_box || 1) ||
                               effectiveMultiplo !== (existing.multiplo_venda || 1) ||
                               (d.barcode !== undefined && d.barcode !== existing.barcode);

          if (existing.status_estoque !== newStatus || existing.estoque !== effectiveQtd || nameChanged || priceChanged || flagsChanged) {
            const updateObj: any = {
              id: existing.id,
              status_estoque: newStatus,
              estoque: effectiveQtd,
              venda_somente_box: vendaSomenteBox,
              has_box_discount: hasBoxDiscount,
              is_last_units: isLastUnits,
              qtd_box: effectiveQtdBox,
              multiplo_venda: effectiveMultiplo
            };
            if (nameChanged) updateObj.nome = d.nome;
            if (precoUnitario !== undefined) updateObj.preco_unitario = precoUnitario;
            if (precoBox !== undefined) updateObj.preco_box = precoBox;
            if (d.barcode !== undefined && d.barcode !== existing.barcode) updateObj.barcode = d.barcode;

            matchedUpdatesMap.set(existing.id, updateObj);
            if (newStatus === 'esgotado') newOutOfStock.push({ sku: existing.sku, nome: existing.nome });
            else if (newStatus === 'ultimas') newLastUnits.push({ sku: existing.sku, nome: existing.nome });
          }
        } else {
          unregistered.push({ sku: d.sku, qtd: d.qtd });

          const newStatus = d.qtd <= 0 ? 'esgotado' : d.qtd < 10 ? 'ultimas' : 'normal';
          const isLastUnits = d.qtd > 0 && d.qtd < 10;
          let precoUnitario = d.precoPadrao || 0;
          let precoBox = d.precoTabela4 !== undefined ? d.precoTabela4 : 0;
          const vendaSomenteBox = d.unidade === 'BX';
          const hasBoxDiscount = d.precoTabela4 !== undefined &&
                                 d.unidade === 'UN' &&
                                 d.precoTabela4 > 0 &&
                                 Math.abs(d.precoTabela4 - precoUnitario) > 0.01;

          if (vendaSomenteBox) {
            precoBox = d.precoPadrao || 0;
            if (precoBox) precoUnitario = precoBox / (d.qtdBox || 1);
          }

          newProductsToInsert.push({
            company_id: companyId,
            brand_id: selectedBrandId,
            sku: d.sku,
            nome: d.nome || `Produto ${d.sku}`,
            preco_unitario: precoUnitario,
            preco_box: precoBox,
            qtd_box: d.qtdBox || 1,
            venda_somente_box: vendaSomenteBox,
            has_box_discount: hasBoxDiscount,
            is_last_units: isLastUnits,
            multiplo_venda: d.multiploVenda || 1,
            status_estoque: newStatus,
            estoque: d.qtd,
            barcode: d.barcode || null,
            category_id: null,
            categoria_pendente: true,
            imagem_pendente: true,
          });
        }
      }

      const missingUpdates: any[] = [];
      const missingOutOfStock: { sku: string, nome: string }[] = [];
      for (const p of existingProducts) {
        if (!matchedExistingIds.has(p.id) && (p.status_estoque !== 'esgotado' || (p.estoque ?? 0) !== 0)) {
          missingUpdates.push({ id: p.id, status_estoque: 'esgotado', estoque: 0 });
          missingOutOfStock.push({ sku: p.sku, nome: p.nome });
        }
      }

      const applyChanges = async (zeroMissing: boolean) => {
        const finalUpdates = zeroMissing
          ? [...Array.from(matchedUpdatesMap.values()), ...missingUpdates]
          : Array.from(matchedUpdatesMap.values());
        const finalOutOfStock = zeroMissing
          ? [...newOutOfStock, ...missingOutOfStock]
          : newOutOfStock;

        let updatedCount = 0;
        let updateErrors = 0;
        const failedItems: { sku: string, nome?: string, reason: string }[] = [];
        const existingById = new Map(existingProducts.map(p => [p.id, p]));

        if (finalUpdates.length > 0) {
          const batchSize = 20;
          for (let i = 0; i < finalUpdates.length; i += batchSize) {
            const batch = finalUpdates.slice(i, i + batchSize);
            const results = await Promise.all(batch.map(u => {
              const { id, ...data } = u;
              return supabase!.from('products').update(data).eq('id', id);
            }));

            for (let j = 0; j < results.length; j++) {
              if (results[j].error) {
                // Retry individual uma vez
                const { id, ...data } = batch[j];
                const retry = await supabase!.from('products').update(data).eq('id', id);
                if (retry.error) {
                  updateErrors++;
                  const refProd = existingById.get(id);
                  failedItems.push({
                    sku: refProd?.sku || id,
                    nome: data.nome || refProd?.nome,
                    reason: retry.error.message || 'Erro ao atualizar produto',
                  });
                  console.error('Erro ao atualizar produto:', id, retry.error);
                } else {
                  updatedCount++;
                }
              } else {
                updatedCount++;
              }
            }
            setProgress(Math.round(((i + batch.length) / finalUpdates.length) * 100));
          }
        }

        let insertedCount = 0;
        let insertErrorCount = 0;
        if (newProductsToInsert.length > 0) {
          const batchSize = 20;
          for (let i = 0; i < newProductsToInsert.length; i += batchSize) {
            const batch = newProductsToInsert.slice(i, i + batchSize);
            const { error: insertError } = await supabase!.from('products').insert(batch);
            if (!insertError) {
              insertedCount += batch.length;
            } else {
              console.warn('Lote de inserção falhou, tentando item a item:', insertError.message);
              for (const item of batch) {
                const { error: singleErr } = await supabase!.from('products').insert([item]);
                if (!singleErr) {
                  insertedCount++;
                } else if (singleErr.code === '23505') {
                  // Conflito de chave única: tenta atualizar na mesma marca verificando se alguma linha realmente foi atualizada
                  const { data: updatedRows, error: fallbackUpdErr } = await supabase!
                    .from('products')
                    .update({
                      status_estoque: item.status_estoque,
                      estoque: item.estoque,
                      preco_unitario: item.preco_unitario,
                      preco_box: item.preco_box,
                      venda_somente_box: item.venda_somente_box,
                      has_box_discount: item.has_box_discount,
                      is_last_units: item.is_last_units,
                      nome: item.nome,
                    })
                    .eq('company_id', companyId)
                    .eq('brand_id', selectedBrandId)
                    .eq('sku', item.sku)
                    .select('id');
                  if (!fallbackUpdErr && updatedRows && updatedRows.length > 0) {
                    updatedCount++;
                  } else {
                    insertErrorCount++;
                    failedItems.push({
                      sku: item.sku,
                      nome: item.nome,
                      reason: fallbackUpdErr?.message || 'Conflito de duplicidade no banco (SKU ou código de barras já cadastrado em outra marca)',
                    });
                  }
                } else {
                  insertErrorCount++;
                  failedItems.push({
                    sku: item.sku,
                    nome: item.nome,
                    reason: singleErr.message || 'Erro ao inserir produto',
                  });
                  console.error('Erro ao inserir produto:', item.sku, singleErr);
                }
              }
            }
          }
        }

        setFailedUploadItems(failedItems);
        setUnregisteredSkus(unregistered);
        setOutOfStockSkus(finalOutOfStock);
        setLastUnitsSkus(newLastUnits);
        if (failedItems.length > 0) setShowSyncReport(true);
        else if (unregistered.length > 0) setShowUnregisteredAlert(true);
        else setShowSyncReport(true);

        setIsUploading(false);
        setUploadedFiles([]);
        const insertedMsg = insertedCount > 0 ? ` ${insertedCount} novos cadastrados (Pendências).` : '';
        const errMsg = (updateErrors + insertErrorCount) > 0 ? ` (${updateErrors + insertErrorCount} não subiram — veja detalhes no relatório).` : '';
        setStatus({
          type: (updateErrors + insertErrorCount) > 0 ? 'warning' : 'success',
          message: `Sincronização concluída! ${syncData.length} lidos do arquivo, ${updatedCount} atualizados.${insertedMsg}${errMsg}`
        });
        if (onRefresh) onRefresh();
      };

      const activeExistingCount = existingProducts.filter(p => p.status_estoque !== 'esgotado').length;
      if (activeExistingCount >= 20 && missingUpdates.length / activeExistingCount >= 0.85) {
        setStockWipeConfirm({
          fileCount: syncData.length,
          activeCount: activeExistingCount,
          outOfStockCount: missingUpdates.length,
          onKeepExisting: async () => {
            setStockWipeConfirm(null);
            await applyChanges(false);
          },
          onZeroMissing: async () => {
            setStockWipeConfirm(null);
            await applyChanges(true);
          },
        });
        return;
      }

      await applyChanges(true);
    } catch (error: any) {
      setIsUploading(false);
      setStatus({ type: 'error', message: `Erro: ${error.message}` });
    }
  };

  const processCatalog = async () => {
    if (uploadMode === 'stock') { processStockSync(); return; }
    if (!companyId || !selectedBrandId || uploadedFiles.length === 0 || !supabase) {
      setStatus({ type: 'error', message: 'Selecione uma marca e adicione arquivos primeiro.' });
      return;
    }
    setIsUploading(true); setStatus({ type: 'info', message: 'Lendo arquivos...' }); setProgress(0);
    try {
      let authUser = null;
      try {
        const { data: { user } } = await supabase.auth.getUser();
        authUser = user;
      } catch (err) {
        const { data: { session } } = await supabase.auth.getSession();
        authUser = session?.user || null;
      }

      if (authUser) {
        console.log('Upload iniciado por:', authUser.email, 'para empresa:', companyId);
        const { data: profile } = await supabase.from('profiles').select('*').eq('id', authUser.id).maybeSingle();
        if (profile && profile.company_id !== companyId) {
          console.warn('AVISO: O company_id do perfil não coincide com o companyId do componente!');
        }
      } else {
        console.log('Upload iniciado (sem sessão Auth) para empresa:', companyId);
      }

      const { data: brandData } = await supabase.from('brands').select('name, margin_percentage').eq('id', selectedBrandId).single();
      const margin = brandData?.margin_percentage || 0;
      const { data: initialCategories } = await supabase.from('categories').select('id, nome').eq('company_id', companyId).eq('brand_id', selectedBrandId);
      let categories: { id: string, nome: string }[] = (initialCategories || []).map(c => ({ id: String(c.id), nome: c.nome }));

      // Buscando TODOS os produtos da marca de forma paginada (evita limite de 1000 linhas)
      const { data: brandProducts } = await fetchAllProductsPaged(companyId, {
        brandId: selectedBrandId,
        select: 'id, nome, preco_unitario, preco_box, imagem, sku, barcode, category_id, estoque',
      });

      const brandProductsList = brandProducts ? [...brandProducts] : [];
      const productsMap = new Map<string, any>();
      for (const p of brandProductsList) {
        const skuClean = p.sku.toUpperCase().trim();
        productsMap.set(skuClean, p);
        const skuNoDots = skuClean.replace(/\./g, '');
        if (skuNoDots !== skuClean && !productsMap.has(skuNoDots)) {
          productsMap.set(skuNoDots, p);
        }
      }

      const processedSkus = new Set<string>();
      const matchedExistingIds = new Set<string>();
      let totalProducts = 0;
      let savedCount = 0;
      let lowConfidenceCount = 0;
      const detectedPriceChanges: { sku: string, old: number, new: number }[] = [];
      const failedItems: { sku: string, nome?: string, reason: string }[] = [];

      for (let i = 0; i < uploadedFiles.length; i++) {
        const { file } = uploadedFiles[i];
        setStatus({ type: 'info', message: `Lendo ${i + 1}/${uploadedFiles.length}: ${file.name}` });

        let categoriaIdParaArquivo: string | null = null;
        if (useCatalogNameAsCategory) {
          const categoryName = file.name.replace(/\.[^/.]+$/, '').replace(/[0-9]/g, '').trim() || 'Geral';
          const existingCat = categories.find(c => c.nome.toLowerCase() === categoryName.toLowerCase());
          if (existingCat) { categoriaIdParaArquivo = existingCat.id; }
          else {
            const { data: newCat, error: catError } = await supabase.from('categories').insert([{ company_id: companyId, brand_id: selectedBrandId, nome: categoryName, ativo: true }]).select('id, nome').single();
            if (catError) {
              console.error('Erro ao criar categoria:', catError);
              throw new Error(`Erro ao criar categoria (RLS?): ${catError.message}`);
            }
            if (newCat) { categoriaIdParaArquivo = String(newCat.id); categories.push({ id: categoriaIdParaArquivo, nome: newCat.nome }); }
          }
        }

        let extractedProducts: ParsedCatalogProduct[];
        try {
          extractedProducts = await parseCatalogFile(file);
        } catch (err: any) {
          console.error('Erro ao ler arquivo', file.name, err);
          setStatus({ type: 'warning', message: `Não consegui ler ${file.name}: ${err.message}` });
          setProgress(Math.round(((i + 1) / uploadedFiles.length) * 100));
          continue;
        }

        totalProducts += extractedProducts.length;
        setStatus({ type: 'info', message: `Salvando ${extractedProducts.length} produtos de ${file.name}...` });

        const updatesQueue: { id: string, data: any }[] = [];
        const updatesQueueById = new Map<string, number>();
        const insertsQueue: any[] = [];
        const insertsQueueBySku = new Map<string, number>();

        for (const extracted of extractedProducts) {
          const sku = extracted.sku;
          const skuUpper = sku.toUpperCase().trim();
          const skuNoDots = skuUpper.replace(/\./g, '');
          processedSkus.add(skuUpper);
          processedSkus.add(skuNoDots);

          let existing = productsMap.get(skuUpper) || productsMap.get(skuNoDots);

          if (!existing) {
            existing = brandProductsList.find(p => {
              const pSkuClean = p.sku.toUpperCase().trim();
              return pSkuClean.replace(/\./g, '') === skuNoDots;
            });
          }

          if (existing?.id) matchedExistingIds.add(existing.id);

          const targetSku = existing ? existing.sku : sku;

          // Itens de baixa confiança (PDF) só criam produto novo; nunca sobrescrevem
          // um produto já cadastrado, pra não arriscar corromper dado real com um "chute".
          if (existing && extracted.low_confidence) {
            lowConfidenceCount++;
            continue;
          }

          if (existing && catalogType === 'replenishment' && (existing.preco_unitario || 0) !== extracted.preco_unitario) {
            const m = margin > 0 ? (1 + margin / 100) : 1;
            detectedPriceChanges.push({ sku: targetSku, old: (existing.preco_unitario || 0) * m, new: extracted.preco_unitario * m });
          }

          let categoriaId = extracted.low_confidence ? null : categoriaIdParaArquivo;
          if (!extracted.low_confidence && !useCatalogNameAsCategory && extracted.category_name) {
            const foundCat = categories.find(c => c.nome.toLowerCase() === extracted.category_name!.toLowerCase());
            if (foundCat) categoriaId = foundCat.id;
          }
          if (!categoriaId && existing?.category_id) {
            categoriaId = existing.category_id;
          }

          const vendaSomenteBox = extracted.unidade === 'BX';
          const effectiveBoxPrice = extracted.preco_box > 0 ? extracted.preco_box : (existing?.preco_box || 0);
          const hasBoxDiscount = !vendaSomenteBox && effectiveBoxPrice > 0 && Math.abs(effectiveBoxPrice - extracted.preco_unitario) > 0.01;

          if (extracted.low_confidence) lowConfidenceCount++;

          const productData: any = {
            company_id: companyId,
            brand_id: selectedBrandId,
            sku: targetSku,
            nome: extracted.nome,
            preco_unitario: extracted.preco_unitario,
            preco_box: effectiveBoxPrice,
            qtd_box: extracted.qtd_box,
            venda_somente_box: vendaSomenteBox,
            has_box_discount: hasBoxDiscount,
            is_last_units: extracted.status_estoque === 'ultimas',
            multiplo_venda: extracted.multiplo_venda,
            status_estoque: extracted.status_estoque,
            category_id: categoriaId,
            categoria_pendente: !categoriaId,
            imagem_pendente: existing ? !existing.imagem : true,
            barcode: extracted.barcode || null,
          };

          if (extracted.estoque !== undefined) {
            productData.estoque = extracted.estoque;
          } else if (existing?.estoque !== undefined && existing?.estoque !== null) {
            productData.estoque = existing.estoque;
          } else if (extracted.status_estoque !== 'esgotado') {
            // Produtos importados de PDF/Excel sem coluna de estoque não devem ficar com estoque = 0 (que marca como esgotado na UI)
            productData.estoque = null;
          }

          if (existing?.imagem) productData.imagem = existing.imagem;

          if (existing?.id) {
            const prevIdx = updatesQueueById.get(existing.id);
            if (prevIdx !== undefined) {
              updatesQueue[prevIdx] = { id: existing.id, data: productData };
            } else {
              updatesQueueById.set(existing.id, updatesQueue.length);
              updatesQueue.push({ id: existing.id, data: productData });
            }
          } else {
            const prevInsIdx = insertsQueueBySku.get(skuUpper);
            if (prevInsIdx !== undefined) {
              insertsQueue[prevInsIdx] = productData;
            } else {
              insertsQueueBySku.set(skuUpper, insertsQueue.length);
              insertsQueue.push(productData);
            }
          }
        }

        const totalOps = Math.max(1, updatesQueue.length + insertsQueue.length);
        let doneOps = 0;
        const batchSize = 20;

        // 1. Executa atualizações em lotes de 20 com retry individual (sem abortar os demais itens)
        for (let b = 0; b < updatesQueue.length; b += batchSize) {
          const batch = updatesQueue.slice(b, b + batchSize);
          const results = await Promise.all(
            batch.map(u =>
              supabase!
                .from('products')
                .update(u.data)
                .eq('id', u.id)
                .select('id, nome, preco_unitario, preco_box, imagem, sku, barcode, category_id, estoque')
            )
          );

          for (let j = 0; j < results.length; j++) {
            const res = results[j];
            const item = batch[j];
            if (!res.error) {
              savedCount++;
              const savedProduct = res.data?.[0] || { id: item.id, ...item.data };
              const savedSkuClean = savedProduct.sku.toUpperCase().trim();
              productsMap.set(savedSkuClean, savedProduct);
              productsMap.set(savedSkuClean.replace(/\./g, ''), savedProduct);
            } else {
              const retry = await supabase!
                .from('products')
                .update(item.data)
                .eq('id', item.id)
                .select('id, nome, preco_unitario, preco_box, imagem, sku, barcode, category_id, estoque');
              if (!retry.error) {
                savedCount++;
                const savedProduct = retry.data?.[0] || { id: item.id, ...item.data };
                const savedSkuClean = savedProduct.sku.toUpperCase().trim();
                productsMap.set(savedSkuClean, savedProduct);
                productsMap.set(savedSkuClean.replace(/\./g, ''), savedProduct);
              } else {
                failedItems.push({
                  sku: item.data.sku,
                  nome: item.data.nome,
                  reason: retry.error.message || 'Erro ao atualizar produto',
                });
              }
            }
          }
          doneOps += batch.length;
          setProgress(Math.round(((i + doneOps / totalOps) / uploadedFiles.length) * 100));
        }

        // 2. Executa inserções em lotes de 20 com fallback item a item (sem abortar os demais itens)
        for (let b = 0; b < insertsQueue.length; b += batchSize) {
          const batch = insertsQueue.slice(b, b + batchSize);
          const { data: insertedRows, error: insertError } = await supabase!
            .from('products')
            .insert(batch)
            .select('id, nome, preco_unitario, preco_box, imagem, sku, barcode, category_id, estoque');

          if (!insertError) {
            const rows = insertedRows || batch;
            savedCount += batch.length;
            for (const savedProduct of rows) {
              if (savedProduct.id) matchedExistingIds.add(savedProduct.id);
              const savedSkuClean = savedProduct.sku.toUpperCase().trim();
              productsMap.set(savedSkuClean, savedProduct);
              productsMap.set(savedSkuClean.replace(/\./g, ''), savedProduct);
              brandProductsList.push(savedProduct);
            }
          } else {
            for (const item of batch) {
              const { data: singleRows, error: singleErr } = await supabase!
                .from('products')
                .insert([item])
                .select('id, nome, preco_unitario, preco_box, imagem, sku, barcode, category_id, estoque');

              if (!singleErr) {
                savedCount++;
                const savedProduct = singleRows?.[0] || item;
                if (savedProduct.id) matchedExistingIds.add(savedProduct.id);
                const savedSkuClean = savedProduct.sku.toUpperCase().trim();
                productsMap.set(savedSkuClean, savedProduct);
                productsMap.set(savedSkuClean.replace(/\./g, ''), savedProduct);
                brandProductsList.push(savedProduct);
              } else if (singleErr.code === '23505') {
                const { data: updatedRows, error: fallbackUpdErr } = await supabase!
                  .from('products')
                  .update(item)
                  .eq('company_id', companyId)
                  .eq('brand_id', selectedBrandId)
                  .eq('sku', item.sku)
                  .select('id, nome, preco_unitario, preco_box, imagem, sku, barcode, category_id, estoque');
                if (!fallbackUpdErr && updatedRows && updatedRows.length > 0) {
                  savedCount++;
                  const savedProduct = updatedRows[0];
                  if (savedProduct.id) matchedExistingIds.add(savedProduct.id);
                  const savedSkuClean = savedProduct.sku.toUpperCase().trim();
                  productsMap.set(savedSkuClean, savedProduct);
                  productsMap.set(savedSkuClean.replace(/\./g, ''), savedProduct);
                } else {
                  failedItems.push({
                    sku: item.sku,
                    nome: item.nome,
                    reason: fallbackUpdErr?.message || 'Conflito de duplicidade no banco (SKU ou código de barras já cadastrado em outra marca)',
                  });
                }
              } else {
                failedItems.push({
                  sku: item.sku,
                  nome: item.nome,
                  reason: singleErr.message || 'Erro ao inserir produto',
                });
              }
            }
          }
          doneOps += batch.length;
          setProgress(Math.round(((i + doneOps / totalOps) / uploadedFiles.length) * 100));
        }

        setProgress(Math.round(((i + 1) / uploadedFiles.length) * 100));
      }

      if (catalogType === 'weekly') {
        const { data: existingProducts } = await fetchAllProductsPaged(companyId, { brandId: selectedBrandId });
        if (existingProducts) {
          const missing = existingProducts.filter(p => {
            if (matchedExistingIds.has(p.id)) return false;
            const pSkuClean = p.sku.toUpperCase().trim();
            const pSkuNoDots = pSkuClean.replace(/\./g, '');
            return !processedSkus.has(pSkuClean) && !processedSkus.has(pSkuNoDots);
          });
          if (missing.length > 0) { setMissingProducts(missing); setShowMissingAlert(true); }
        }
      }

      setFailedUploadItems(failedItems);
      setIsUploading(false); setUploadedFiles([]);
      if (detectedPriceChanges.length > 0) {
        setPriceChanges(detectedPriceChanges);
        setShowPriceAlert(true);
      } else if (failedItems.length > 0) {
        setShowSyncReport(true);
      }
      const lowConfMsg = lowConfidenceCount > 0 ? ` ${lowConfidenceCount} produto(s) de PDF foram enviados para Pendências para conferência (nome/preço podem precisar de ajuste).` : '';
      const failedMsg = failedItems.length > 0 ? ` (${failedItems.length} não subiram — veja detalhes no relatório).` : '';
      setStatus({
        type: totalProducts === 0 || failedItems.length > 0 ? 'warning' : 'success',
        message: totalProducts === 0
          ? 'Nenhum produto identificado nos arquivos.'
          : `Concluído! ${totalProducts} lidos do arquivo, ${savedCount} salvos.${lowConfMsg}${failedMsg}`
      });
      if (onRefresh) onRefresh();
    } catch (error: any) {
      setIsUploading(false);
      setStatus({ type: 'error', message: `Erro: ${error.message}` });
    }
  };

  const handleInactivateMissing = async (markAsOutOfStock: boolean) => {
    if (!supabase || missingProducts.length === 0) return;
    if (markAsOutOfStock) {
      const ids = missingProducts.map(p => p.id);
      for (let i = 0; i < ids.length; i += 100) {
        await supabase.from('products').update({ status_estoque: 'esgotado', estoque: 0 }).in('id', ids.slice(i, i + 100));
      }
    }
    setStatus({ type: 'success', message: markAsOutOfStock ? `${missingProducts.length} produtos marcados como esgotados.` : 'Estoque mantido inalterado.' });
    setMissingProducts([]); setShowMissingAlert(false);
  };

  const handleResetCatalog = async () => {
    if (!supabase || !companyId) return;
    setIsResetting(true);
    try {
      let query = supabase.from('products').delete().eq('company_id', companyId);
      if (selectedBrandId) query = query.eq('brand_id', selectedBrandId);
      const { error } = await query;
      if (error) throw error;
      setStatus({ type: 'success', message: 'Catálogo resetado com sucesso!' });
      setShowResetConfirm(false);
    } catch (error: any) { setStatus({ type: 'error', message: `Erro: ${error.message}` }); }
    finally { setIsResetting(false); }
  };

  const toggleCatalogBrand = (brandId: string) => {
    setSelectedCatalogBrands(prev => 
      prev.includes(brandId) 
        ? prev.filter(id => id !== brandId) 
        : [...prev, brandId]
    );
  };

  const generatePdfCatalog = async () => {
    if (selectedCatalogBrands.length === 0) {
      setStatus({ type: 'warning', message: 'Selecione pelo menos uma marca para gerar o catálogo.' });
      return;
    }

    setIsGeneratingPdf(true);
    setDownloadProgress(0);
    setStatus({ type: 'info', message: 'Gerando catálogo PDF...' });

    try {
      // Fetch products (paginado) and categories
      const fetchCatalogProductsPaged = async () => {
        const pageSize = 1000;
        const all: any[] = [];
        let from = 0;
        while (true) {
          let productQuery = supabase!
            .from('products')
            .select('*')
            .in('brand_id', selectedCatalogBrands);

          if (selectedCatalogCategories.length > 0) {
            productQuery = productQuery.in('category_id', selectedCatalogCategories);
          }
          if (!includeOutOfStock) {
            productQuery = productQuery.neq('status_estoque', 'esgotado');
          }
          if (!includeLastUnits) {
            productQuery = productQuery.eq('is_last_units', false);
          }

          const { data, error } = await productQuery
            .order('brand_id')
            .order('category_id')
            .order('nome')
            .range(from, from + pageSize - 1);

          if (error) return { data: all, error };
          const batch = data || [];
          all.push(...batch);
          if (batch.length < pageSize) break;
          from += pageSize;
        }
        return { data: all, error: null };
      };

      const [productsRes, brandsRes, categoriesRes, companyRes] = await Promise.all([
        fetchCatalogProductsPaged(),
        supabase!
          .from('brands')
          .select('id, name, logo_url, margin_percentage')
          .in('id', selectedCatalogBrands),
        supabase!
          .from('categories')
          .select('id, nome')
          .in('brand_id', selectedCatalogBrands),
        supabase!
          .from('companies')
          .select('*')
          .eq('id', companyId)
          .single()
      ]);

      if (productsRes.error) throw productsRes.error;
      if (brandsRes.error) throw brandsRes.error;
      if (categoriesRes.error) throw categoriesRes.error;
      if (companyRes.error) throw companyRes.error;

      let products = productsRes.data || [];
      const company = companyRes.data;
      const brandsMap = new Map((brandsRes.data || []).map(b => [b.id, b]));
      const categoriesMap = new Map((categoriesRes.data || []).map(c => [c.id, c.nome]));

      const now = new Date();
      const isNovidade = (p: any) => {
        if (p.is_new) {
          if (!p.new_until) return true;
          return new Date(p.new_until) > now;
        }
        return p.new_until ? new Date(p.new_until) > now : false;
      };

      const isReposicao = (p: any) => {
        if (p.is_back_in_stock) {
          if (!p.back_in_stock_until) return true;
          return new Date(p.back_in_stock_until) > now;
        }
        return p.back_in_stock_until ? new Date(p.back_in_stock_until) > now : false;
      };

      if (onlyNew && onlyBackInStock) {
        products = products.filter(p => isNovidade(p) || isReposicao(p));
      } else if (onlyNew) {
        products = products.filter(p => isNovidade(p));
      } else if (onlyBackInStock) {
        products = products.filter(p => isReposicao(p));
      }

      if (products.length === 0) {
        let msg = 'Nenhum produto encontrado com os filtros selecionados.';
        if (onlyNew && onlyBackInStock) msg = 'Nenhuma Novidade ou Reposição encontrada para as marcas selecionadas.';
        else if (onlyNew) msg = 'Nenhuma Novidade/Lançamento encontrada para as marcas selecionadas.';
        else if (onlyBackInStock) msg = 'Nenhuma Reposição de estoque encontrada para as marcas selecionadas.';
        throw new Error(msg);
      }

      const doc = new jsPDF();
      const pageWidth = doc.internal.pageSize.getWidth();
      const pageHeight = doc.internal.pageSize.getHeight();
      const margin = 10;
      const cardWidth = 60;
      const cardHeight = 82;
      const gap = 4;
      const cols = 3;

      // Helper to load image
      const loadImage = (url: string): Promise<string | null> => {
        return new Promise((resolve) => {
          const img = new Image();
          img.crossOrigin = 'Anonymous';
          img.onload = () => {
            const canvas = document.createElement('canvas');
            canvas.width = img.width;
            canvas.height = img.height;
            const ctx = canvas.getContext('2d');
            if (!ctx) { resolve(null); return; }
            ctx.drawImage(img, 0, 0);
            resolve(canvas.toDataURL('image/jpeg', 0.8));
          };
          img.onerror = () => resolve(null);
          img.src = url;
        });
      };

      // Header e Footer
      const drawHeaderAndFooter = async (pageNumber: number, title: string) => {
        // Footer (Página e Data no canto direito inferior)
        doc.setFontSize(8);
        doc.setTextColor(148, 163, 184);
        const footerText = `${new Date().toLocaleDateString('pt-BR')} | Página ${pageNumber}`;
        doc.text(footerText, pageWidth - margin, pageHeight - 8, { align: 'right' });

        // Header
        if (pageNumber > 1) { // Só desenha header se não for a capa
          // Categoria no lado esquerdo (Diminuído conforme solicitado)
          doc.setFontSize(10);
          doc.setTextColor(30, 41, 59);
          doc.setFont('helvetica', 'bold');
          doc.text(title.toUpperCase(), margin, 20);
          
          doc.setDrawColor(241, 245, 249);
          doc.line(margin, 23, pageWidth - margin, 23);
        }
      };

      // Cover Page
      const drawCover = async () => {
        // Logo centralizado
        const mainLogo = company.logo_url || (brandsRes.data && brandsRes.data[0]?.logo_url);
        if (mainLogo) {
          const logo64 = await loadImage(mainLogo);
          if (logo64) {
            try {
              doc.addImage(logo64, 'JPEG', pageWidth / 2 - 30, pageHeight / 3, 60, 30);
            } catch (e) { console.error('Cover logo error', e); }
          }
        }

        let catalogSubTitle = '';
        if (onlyNew && onlyBackInStock) catalogSubTitle = 'Novidades & Reposições de Estoque';
        else if (onlyNew) catalogSubTitle = 'Novidades & Lançamentos';
        else if (onlyBackInStock) catalogSubTitle = 'Reposições de Estoque';

        doc.setFontSize(32);
        doc.setTextColor(236, 72, 153);
        doc.setFont('helvetica', 'bold');
        doc.text('Catálogo de Produtos', pageWidth / 2, pageHeight / 2 + 15, { align: 'center' });
        
        if (catalogSubTitle) {
          doc.setFontSize(14);
          doc.setTextColor(245, 158, 11);
          doc.setFont('helvetica', 'bold');
          doc.text(catalogSubTitle.toUpperCase(), pageWidth / 2, pageHeight / 2 + 27, { align: 'center' });
        }

        doc.setFontSize(12);
        doc.setTextColor(148, 163, 184);
        doc.setFont('helvetica', 'normal');
        doc.text(company.nome, pageWidth / 2, pageHeight / 2 + 40, { align: 'center' });

        doc.setFontSize(12);
        doc.text(new Date().toLocaleDateString('pt-BR'), pageWidth / 2, pageHeight - 30, { align: 'center' });
      };

      await drawCover();
      let pageCount = 1;

      // Group by brand then category
      const grouped: Record<string, Record<string, any[]>> = {};
      products.forEach(p => {
        const brand = brandsMap.get(p.brand_id);
        const brandName = brand?.name || 'Sem Marca';
        const categoryName = categoriesMap.get(p.category_id) || 'Sem Categoria';
        if (!grouped[brandName]) grouped[brandName] = {};
        if (!grouped[brandName][categoryName]) grouped[brandName][categoryName] = [];
        
        // Aplicar margem de venda no preço para o PDF
        const marginMultiplier = 1 + (brand?.margin_percentage || 0) / 100;
        const sellingPrice = (p.preco_unitario || 0) * marginMultiplier;
        const sellingBoxPrice = (p.preco_box || 0) * marginMultiplier;

        grouped[brandName][categoryName].push({
          ...p,
          preco_unitario_venda: sellingPrice,
          preco_box_venda: sellingBoxPrice
        });
      });

      const totalProducts = products.length;
      let processedProducts = 0;

      for (const [brandName, categories] of Object.entries(grouped)) {
        const brand = brandsRes.data?.find(b => b.name === brandName);
        
        for (const [categoryName, categoryProducts] of Object.entries(categories)) {
          // Nova página para cada categoria (e brand se mudar)
          doc.addPage();
          pageCount++;
          await drawHeaderAndFooter(pageCount, categoryName);
          
          let currentY = 30;
          let colIndex = 0;

          for (const p of categoryProducts) {
            processedProducts++;
            setDownloadProgress(Math.round((processedProducts / totalProducts) * 100));

            if (currentY + cardHeight > pageHeight - 10) {
              doc.addPage();
              pageCount++;
              await drawHeaderAndFooter(pageCount, categoryName);
              currentY = 30;
              colIndex = 0;
            }

            const x = margin + colIndex * (cardWidth + gap);
            const y = currentY;

            // Card Border
            doc.setDrawColor(241, 245, 249); 
            doc.roundedRect(x, y, cardWidth, cardHeight, 3, 3);

            // Image
            if (p.imagem) {
              const base64 = await loadImage(p.imagem);
              if (base64) {
                try {
                  doc.addImage(base64, 'JPEG', x + 2, y + 2, cardWidth - 4, 45);
                } catch (e) { console.error('Image add error', e); }
              }
            } else {
              doc.setFillColor(248, 250, 252);
              doc.rect(x + 2, y + 2, cardWidth - 4, 45, 'F');
              doc.setFontSize(8);
              doc.setTextColor(203, 213, 225);
              doc.text('Sem imagem', x + cardWidth / 2, y + 25, { align: 'center' });
            }

            // Product Info
            doc.setTextColor(30, 41, 59);
            doc.setFont('helvetica', 'bold');
            doc.setFontSize(8);
            const nameLines = doc.splitTextToSize(p.nome, cardWidth - 6);
            doc.text(nameLines.slice(0, 2), x + 3, y + 52);

            doc.setFont('helvetica', 'normal');
            doc.setFontSize(7);
            doc.setTextColor(148, 163, 184);
            doc.text(`SKU: ${p.sku}`, x + 3, y + 62);

            // Sale Price
            doc.setFontSize(10);
            doc.setTextColor(219, 39, 119); // rose-600
            doc.setFont('helvetica', 'bold');
            doc.text(`R$ ${Number(p.preco_unitario_venda).toFixed(2)}`, x + 3, y + 68);

            // Box Sale Price
            if (p.preco_box_venda > 0) {
              doc.setFontSize(7);
              doc.setTextColor(100, 116, 139);
              doc.setFont('helvetica', 'normal');
              doc.text(`Box: R$ ${Number(p.preco_box_venda).toFixed(2)} (${p.qtd_box} un)`, x + 3, y + 73);
            }

            // Varieties Listing
            if (p.variacoes_flat && p.variacoes_flat.length > 0) {
              doc.setFontSize(5);
              doc.setTextColor(148, 163, 184);
              doc.setFont('helvetica', 'normal');
              const varietiesStr = p.variacoes_flat.map((v: any) => v.nome).join(' • ');
              const varietyLines = doc.splitTextToSize(varietiesStr, cardWidth - 6);
              doc.text(varietyLines.slice(0, 2), x + 3, y + 76);
            }

            // Status Badge
            const pIsNew = isNovidade(p);
            const pIsBack = isReposicao(p);

            if (pIsNew) {
              doc.setFillColor(245, 158, 11);
              doc.roundedRect(x + 3, y + 78, 25, 3.5, 0.5, 0.5, 'F');
              doc.setTextColor(255, 255, 255);
              doc.setFontSize(5);
              doc.setFont('helvetica', 'bold');
              doc.text('NOVIDADE', x + 15.5, y + 80.5, { align: 'center' });
            } else if (pIsBack) {
              doc.setFillColor(16, 185, 129);
              doc.roundedRect(x + 3, y + 78, 25, 3.5, 0.5, 0.5, 'F');
              doc.setTextColor(255, 255, 255);
              doc.setFontSize(5);
              doc.setFont('helvetica', 'bold');
              doc.text('REPOSIÇÃO', x + 15.5, y + 80.5, { align: 'center' });
            } else if (p.status_estoque === 'esgotado' || p.is_last_units) {
              const statusText = p.status_estoque === 'esgotado' ? 'ESGOTADO' : 'ÚLTIMAS';
              const badgeColor = p.status_estoque === 'esgotado' ? [15, 23, 42] : [244, 63, 94];
              doc.setFillColor(badgeColor[0], badgeColor[1], badgeColor[2]);
              doc.roundedRect(x + 3, y + 78, 25, 3.5, 0.5, 0.5, 'F');
              doc.setTextColor(255, 255, 255);
              doc.setFontSize(5);
              doc.setFont('helvetica', 'bold');
              doc.text(statusText, x + 15.5, y + 80.5, { align: 'center' });
            }

            colIndex++;
            if (colIndex >= cols) {
              colIndex = 0;
              currentY += cardHeight + gap;
            }
          }
        }
      }

      doc.save(`Catalogo_VendPro_${new Date().getTime()}.pdf`);
      setStatus({ type: 'success', message: 'Catálogo gerado com sucesso!' });
    } catch (error: any) {
      console.error('Erro ao gerar PDF:', error);
      setStatus({ type: 'error', message: `Erro ao gerar catálogo: ${error.message}` });
    } finally {
      setIsGeneratingPdf(false);
    }
  };

  const statusColors: Record<string, string> = {
    success: 'bg-emerald-50 text-emerald-800 border-emerald-100',
    error: 'bg-rose-50 text-rose-800 border-rose-100',
    warning: 'bg-amber-50 text-amber-800 border-amber-100',
    info: 'bg-blue-50 text-blue-800 border-blue-100',
  };

  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="p-4 md:p-6 space-y-4">

      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-8 h-8 bg-primary/10 rounded-lg flex items-center justify-center text-primary">
            <Upload size={16} strokeWidth={2} />
          </div>
          <div>
            <h1 className="text-base font-black text-slate-900 uppercase tracking-tight">Upload de Catálogo</h1>
            <p className="text-xs text-slate-400">Atualize estoque ou adicione produtos com IA</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Mode toggle */}
          <div className="bg-slate-100 p-0.5 rounded-lg flex gap-0.5">
            {(['catalog', 'stock'] as UploadMode[]).map(mode => (
              <button key={mode} onClick={() => { setUploadMode(mode); setUploadedFiles([]); setStatus(null); }}
                className={`px-3 py-1.5 rounded-md text-[10px] font-black uppercase tracking-wide transition-all flex items-center gap-1.5 ${uploadMode === mode ? 'bg-white text-primary shadow-sm' : 'text-slate-400 hover:text-slate-600'}`}>
                {mode === 'catalog' ? <><Sparkles size={10} strokeWidth={3} /> Catálogo (Excel/HTML/PDF)</> : <><Database size={10} strokeWidth={3} /> Estoque (Excel/HTML)</>}
              </button>
            ))}
          </div>

          {uploadMode === 'catalog' && (
            <div className="bg-slate-100 p-0.5 rounded-lg flex gap-0.5">
              {(['weekly', 'replenishment'] as CatalogType[]).map(t => (
                <button key={t} onClick={() => setCatalogType(t)}
                  className={`px-3 py-1.5 rounded-md text-[10px] font-black uppercase tracking-wide transition-all ${catalogType === t ? 'bg-primary text-white shadow-sm' : 'text-slate-400 hover:text-slate-600'}`}>
                  {t === 'weekly' ? 'Semanal' : 'Reposição'}
                </button>
              ))}
            </div>
          )}

          <button onClick={() => setShowResetConfirm(true)} className="px-3 py-1.5 rounded-lg text-[10px] font-black uppercase text-rose-600 bg-rose-50 hover:bg-rose-500 hover:text-white border border-rose-100 transition-all flex items-center gap-1.5">
            <Trash2 size={10} strokeWidth={3} /> Resetar
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Config */}
        <div className="space-y-3">
          <div className="bg-white rounded-xl border border-slate-100 shadow-sm p-4 space-y-3">
            <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
              <Zap size={12} className="text-primary" />
              <span className="text-[10px] font-black text-slate-600 uppercase tracking-widest">Configurações</span>
            </div>

            <div>
              <label className="text-xs font-black text-slate-400 uppercase tracking-widest mb-1 block">Marca</label>
              <div className="relative">
                <select className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs font-bold text-slate-700 outline-none focus:border-primary/40 appearance-none"
                  value={selectedBrandId || ''} onChange={e => setSelectedBrandId(e.target.value)}>
                  {brands.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
                <ChevronDown size={12} className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-300 pointer-events-none" />
              </div>
            </div>

            {uploadMode === 'catalog' && (
              <label className="flex items-center gap-3 p-2.5 bg-slate-50 rounded-lg border border-slate-100 cursor-pointer hover:border-primary/20 transition-all">
                <div className={`w-5 h-5 rounded-md border-2 flex items-center justify-center transition-all shrink-0 ${useCatalogNameAsCategory ? 'bg-primary border-primary' : 'border-slate-300 bg-white'}`}>
                  {useCatalogNameAsCategory && <CheckCircle2 size={12} className="text-white" strokeWidth={3} />}
                </div>
                <input type="checkbox" className="hidden" checked={useCatalogNameAsCategory} onChange={e => setUseCatalogNameAsCategory(e.target.checked)} />
                <div>
                  <p className="text-xs font-bold text-slate-700">Criar categoria com nome do arquivo</p>
                  <p className="text-[9px] text-slate-400">Se desativado, fica pendente para categorizar manualmente</p>
                </div>
              </label>
            )}

            <div className={`p-2.5 rounded-lg border text-xs leading-relaxed ${uploadMode === 'stock' ? 'bg-blue-50 border-blue-100 text-blue-700' : catalogType === 'weekly' ? 'bg-amber-50 border-amber-100 text-amber-700' : 'bg-slate-50 border-slate-100 text-slate-500'}`}>
              {uploadMode === 'stock' ? 'Atualiza status de disponibilidade via Excel ou HTML (Normal, Últimas, Esgotado).'
                : catalogType === 'weekly' ? 'Catálogo semanal: atualiza preços e identifica produtos fora de linha.'
                  : 'Reposição: adiciona/atualiza produtos específicos sem afetar os demais.'}
            </div>
          </div>

          {/* Download Section */}
          <div className="bg-white rounded-xl border border-slate-100 shadow-sm p-4 space-y-4">
            <div className="flex items-center gap-2 pb-2 border-b border-slate-100">
              <Download size={12} className="text-primary" />
              <span className="text-[10px] font-black text-slate-600 uppercase tracking-widest">Download de Catálogo</span>
            </div>

            <div className="space-y-3">
              <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">Filtros do Catálogo</p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <label className="flex items-center gap-2 p-2 rounded-lg border border-slate-100 bg-slate-50 cursor-pointer group hover:border-amber-200 transition-all">
                  <div className={`w-4 h-4 rounded border flex items-center justify-center transition-all ${onlyNew ? 'bg-amber-500 border-amber-500' : 'bg-white border-slate-200 group-hover:border-slate-300'}`}>
                    {onlyNew && <CheckCircle2 size={10} className="text-white" strokeWidth={3} />}
                  </div>
                  <input type="checkbox" className="hidden" checked={onlyNew} onChange={e => setOnlyNew(e.target.checked)} />
                  <span className="text-[10px] font-black text-slate-700 uppercase tracking-tight">Somente Novidades</span>
                </label>

                <label className="flex items-center gap-2 p-2 rounded-lg border border-slate-100 bg-slate-50 cursor-pointer group hover:border-emerald-200 transition-all">
                  <div className={`w-4 h-4 rounded border flex items-center justify-center transition-all ${onlyBackInStock ? 'bg-emerald-500 border-emerald-500' : 'bg-white border-slate-200 group-hover:border-slate-300'}`}>
                    {onlyBackInStock && <CheckCircle2 size={10} className="text-white" strokeWidth={3} />}
                  </div>
                  <input type="checkbox" className="hidden" checked={onlyBackInStock} onChange={e => setOnlyBackInStock(e.target.checked)} />
                  <span className="text-[10px] font-black text-slate-700 uppercase tracking-tight">Somente Reposições</span>
                </label>

                <label className="flex items-center gap-2 p-2 rounded-lg border border-slate-100 bg-slate-50 cursor-pointer group hover:border-rose-200 transition-all">
                  <div className={`w-4 h-4 rounded border flex items-center justify-center transition-all ${includeOutOfStock ? 'bg-rose-500 border-rose-500' : 'bg-white border-slate-200 group-hover:border-slate-300'}`}>
                    {includeOutOfStock && <CheckCircle2 size={10} className="text-white" strokeWidth={3} />}
                  </div>
                  <input type="checkbox" className="hidden" checked={includeOutOfStock} onChange={e => setIncludeOutOfStock(e.target.checked)} />
                  <span className="text-[10px] font-bold text-slate-600 uppercase tracking-tight">Incluir Esgotados</span>
                </label>

                <label className="flex items-center gap-2 p-2 rounded-lg border border-slate-100 bg-slate-50 cursor-pointer group hover:border-amber-200 transition-all">
                  <div className={`w-4 h-4 rounded border flex items-center justify-center transition-all ${includeLastUnits ? 'bg-amber-500 border-amber-500' : 'bg-white border-slate-200 group-hover:border-slate-300'}`}>
                    {includeLastUnits && <CheckCircle2 size={10} className="text-white" strokeWidth={3} />}
                  </div>
                  <input type="checkbox" className="hidden" checked={includeLastUnits} onChange={e => setIncludeLastUnits(e.target.checked)} />
                  <span className="text-[10px] font-bold text-slate-600 uppercase tracking-tight">Incluir Últimas Unidades</span>
                </label>
              </div>

              {(onlyNew || onlyBackInStock) && (
                <div className="p-2.5 bg-amber-50 border border-amber-200/60 rounded-lg text-[10px] font-bold text-amber-800 flex items-center gap-2">
                  <Sparkles size={12} className="text-amber-600 shrink-0" />
                  <span>
                    O PDF gerado conterá {onlyNew && onlyBackInStock ? 'somente Novidades e Reposições' : onlyNew ? 'somente Novidades (Lançamentos)' : 'somente Reposições de estoque'}.
                  </span>
                </div>
              )}
            </div>

            <div className="space-y-2">
              <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">Selecione as marcas</p>
              <div className="grid grid-cols-2 gap-2 max-h-40 overflow-y-auto p-1">
                {brands.map(brand => (
                  <label key={brand.id} className={`flex items-center gap-2 p-2 rounded-lg border transition-all cursor-pointer ${selectedCatalogBrands.includes(brand.id) ? 'bg-primary/5 border-primary/20' : 'bg-slate-50 border-slate-100 hover:border-slate-200'}`}>
                    <div className={`w-4 h-4 rounded border flex items-center justify-center transition-all ${selectedCatalogBrands.includes(brand.id) ? 'bg-primary border-primary' : 'bg-white border-slate-200'}`}>
                      {selectedCatalogBrands.includes(brand.id) && <CheckCircle2 size={10} className="text-white" strokeWidth={3} />}
                    </div>
                    <input type="checkbox" className="hidden" checked={selectedCatalogBrands.includes(brand.id)} onChange={() => toggleCatalogBrand(brand.id)} />
                    <span className={`text-[10px] font-bold truncate ${selectedCatalogBrands.includes(brand.id) ? 'text-primary' : 'text-slate-600'}`}>{brand.name}</span>
                  </label>
                ))}
              </div>
            </div>

            {selectedCatalogBrands.length > 0 && availableCategories.length > 0 && (
              <div className="space-y-2">
                <p className="text-[10px] font-bold text-slate-400 uppercase tracking-widest">Filtrar por categorias (opcional)</p>
                <div className="grid grid-cols-2 gap-2 max-h-40 overflow-y-auto p-1">
                  {availableCategories.map(cat => (
                    <label key={cat.id} className={`flex items-center gap-2 p-2 rounded-lg border transition-all cursor-pointer ${selectedCatalogCategories.includes(cat.id) ? 'bg-primary/5 border-primary/20' : 'bg-slate-50 border-slate-100 hover:border-slate-200'}`}>
                      <div className={`w-4 h-4 rounded border flex items-center justify-center transition-all ${selectedCatalogCategories.includes(cat.id) ? 'bg-primary border-primary' : 'bg-white border-slate-200'}`}>
                        {selectedCatalogCategories.includes(cat.id) && <CheckCircle2 size={10} className="text-white" strokeWidth={3} />}
                      </div>
                      <input type="checkbox" className="hidden" checked={selectedCatalogCategories.includes(cat.id)} onChange={() => {
                        setSelectedCatalogCategories(prev => prev.includes(cat.id) ? prev.filter(id => id !== cat.id) : [...prev, cat.id]);
                      }} />
                      <span className={`text-[10px] font-bold truncate ${selectedCatalogCategories.includes(cat.id) ? 'text-primary' : 'text-slate-600'}`}>{cat.nome}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}

            <button
              onClick={generatePdfCatalog}
              disabled={isGeneratingPdf || selectedCatalogBrands.length === 0}
              className={`w-full py-3 rounded-xl font-black text-[10px] uppercase tracking-widest transition-all flex items-center justify-center gap-2 ${
                isGeneratingPdf || selectedCatalogBrands.length === 0
                  ? 'bg-slate-100 text-slate-400 cursor-not-allowed'
                  : 'pink-gradient text-white shadow-lg shadow-primary/20 hover:scale-[1.02] active:scale-[0.98]'
              }`}
            >
              {isGeneratingPdf ? (
                <div className="flex flex-col items-center gap-1 w-full px-4">
                  <div className="flex items-center gap-2">
                    <Loader2 size={12} className="animate-spin" />
                    <span className="truncate">Gerando PDF... {downloadProgress}%</span>
                  </div>
                  <div className="w-full h-1 bg-white/20 rounded-full overflow-hidden">
                    <div className="h-full bg-white transition-all duration-300" style={{ width: `${downloadProgress}%` }} />
                  </div>
                </div>
              ) : (
                <>
                  <Printer size={12} />
                  Gerar Catálogo PDF
                </>
              )}
            </button>
          </div>

          {/* Drop zone */}
          <div 
            onClick={() => !isUploading && fileInputRef.current?.click()}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            className={`border-2 border-dashed rounded-xl p-6 flex flex-col items-center justify-center text-center transition-all cursor-pointer ${
              isUploading ? 'border-slate-100 bg-slate-50 opacity-50 cursor-not-allowed' : 
              isDragging ? 'border-primary bg-primary/5 scale-[0.98]' :
              'border-slate-200 bg-white hover:border-primary hover:bg-primary/5'
            }`}
          >
            <input type="file" ref={fileInputRef} onChange={handleFileSelect} accept={uploadMode === 'stock' ? '.xlsx,.xls,.html,.htm' : '.pdf,.csv,.xlsx,.xls,.html,.htm'} multiple={uploadMode === 'catalog'} className="hidden" />
            <div className="w-10 h-10 bg-primary/10 rounded-lg flex items-center justify-center mb-3">
              <Upload size={20} className="text-primary" strokeWidth={2.5} />
            </div>
            <p className="text-xs font-black text-slate-700 uppercase mb-1">{uploadMode === 'stock' ? 'Selecionar Arquivo de Estoque' : 'Adicionar Arquivos'}</p>
            <p className="text-[9px] text-slate-400">{uploadMode === 'stock' ? 'Excel (.xlsx) ou HTML do Pluggar' : 'PDF, CSV, Excel ou HTML'}</p>
          </div>
        </div>

        {/* File queue */}
        <div className="bg-white rounded-xl border border-slate-100 shadow-sm flex flex-col">
          <div className="flex items-center justify-between px-4 py-3 border-b border-slate-100 bg-slate-50">
            <div className="flex items-center gap-2">
              <FileText size={12} className="text-primary" />
              <span className="text-[10px] font-black text-slate-600 uppercase tracking-widest">Fila de Arquivos</span>
            </div>
            <span className="text-[9px] font-black bg-slate-900 text-white px-2 py-0.5 rounded-full">{uploadedFiles.length}</span>
          </div>

          <div className="flex-1 overflow-y-auto max-h-48 divide-y divide-slate-50">
            <AnimatePresence mode="popLayout">
              {uploadedFiles.length === 0 ? (
                <div className="py-10 flex flex-col items-center justify-center text-slate-300">
                  <FileText size={24} strokeWidth={1.5} className="mb-2 opacity-30" />
                  <p className="text-[9px] font-black uppercase tracking-widest opacity-50">Nenhum arquivo</p>
                </div>
              ) : uploadedFiles.map((item, idx) => (
                <motion.div layout initial={{ opacity: 0, x: 10 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, scale: 0.98 }} key={idx}
                  className="flex items-center gap-3 px-4 py-2.5 hover:bg-slate-50 transition-all">
                  <div className="w-8 h-8 bg-slate-50 rounded-lg flex items-center justify-center border border-slate-100 shrink-0">
                    {item.file.type.includes('image') ? <ImageIcon size={14} className="text-blue-500" strokeWidth={2} /> : <FileText size={14} className="text-rose-500" strokeWidth={2} />}
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-bold text-slate-700 truncate">{item.file.name}</p>
                    <p className="text-[9px] text-slate-400">{(item.file.size / 1024 / 1024).toFixed(2)} MB</p>
                  </div>
                  <button onClick={() => removeFile(idx)} className="w-6 h-6 flex items-center justify-center text-slate-200 hover:text-rose-500 rounded-md transition-all">
                    <Trash2 size={12} strokeWidth={2.5} />
                  </button>
                </motion.div>
              ))}
            </AnimatePresence>
          </div>

          <div className="p-3 border-t border-slate-100">
            <button disabled={isUploading || uploadedFiles.length === 0} onClick={processCatalog}
              className={`w-full py-2.5 rounded-lg text-xs font-black uppercase tracking-wide flex items-center justify-center gap-2 transition-all ${isUploading || uploadedFiles.length === 0 ? 'bg-slate-100 text-slate-400 cursor-not-allowed' : 'bg-slate-900 text-white shadow-lg hover:-translate-y-0.5 active:translate-y-0'}`}>
              {isUploading
                ? <><Loader2 size={14} className="animate-spin" /> {uploadMode === 'stock' ? 'Sincronizando' : 'Processando'}... {progress}%</>
                : uploadMode === 'stock' ? <><RefreshCw size={14} strokeWidth={3} /> Sincronizar Estoque</> : <><Send size={14} strokeWidth={3} /> Processar Arquivos</>}
            </button>
          </div>
        </div>
      </div>

      {/* Status */}
      <AnimatePresence>
        {status && (
          <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
            className={`p-3 rounded-xl flex items-center gap-3 border text-xs font-bold ${statusColors[status.type]}`}>
            {status.type === 'success' ? <CheckCircle2 size={16} /> : <AlertCircle size={16} />}
            {status.message}
          </motion.div>
        )}
      </AnimatePresence>

      {/* Modals */}
      <AnimatePresence>
        {stockWipeConfirm && (
          <div className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
            <motion.div initial={{ opacity: 0, scale: 0.95, y: 10 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: 0.95 }}
              className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl space-y-4 text-center">
              <div className="w-14 h-14 rounded-xl flex items-center justify-center mx-auto border bg-amber-50 border-amber-100">
                <AlertTriangle size={32} className="text-amber-500" />
              </div>
              <div>
                <h2 className="text-base font-black text-slate-900">Atenção: Risco de Zerar Estoque</h2>
                <p className="text-xs text-slate-500 mt-2 leading-relaxed">
                  O arquivo enviado possui apenas <b>{stockWipeConfirm.fileCount}</b> produtos, o que marcaria <b>{stockWipeConfirm.outOfStockCount}</b> de <b>{stockWipeConfirm.activeCount}</b> produtos ativos como <b>ESGOTADOS</b>.
                </p>
                <p className="text-[11px] text-slate-400 mt-1">
                  Se este for um arquivo parcial (ex: filtrado ou paginado no Pluggar), escolha atualizar apenas os itens presentes no arquivo.
                </p>
              </div>
              <div className="flex flex-col gap-2">
                <button
                  onClick={stockWipeConfirm.onKeepExisting}
                  className="w-full py-2.5 rounded-xl text-xs font-black uppercase tracking-wide transition-all bg-primary text-white hover:bg-primary/90 shadow-lg"
                >
                  Atualizar Só os {stockWipeConfirm.fileCount} do Arquivo (Recomendado)
                </button>
                <button
                  onClick={stockWipeConfirm.onZeroMissing}
                  className="w-full py-2.5 rounded-xl text-xs font-black uppercase tracking-wide transition-all bg-rose-50 text-rose-600 hover:bg-rose-100 border border-rose-200"
                >
                  Zerar os {stockWipeConfirm.outOfStockCount} Produtos Ausentes
                </button>
                <button
                  onClick={() => {
                    setStockWipeConfirm(null);
                    setIsUploading(false);
                    setStatus({ type: 'warning', message: 'Sincronização cancelada pelo usuário.' });
                  }}
                  className="w-full py-2 rounded-xl text-xs font-bold text-slate-500 hover:bg-slate-100 transition-all"
                >
                  Cancelar
                </button>
              </div>
            </motion.div>
          </div>
        )}

        {[
          { show: showMissingAlert, icon: <AlertTriangle size={32} className="text-amber-500" />, bg: 'bg-amber-50 border-amber-100', title: 'Produtos Ausentes', desc: `${missingProducts.length} produtos não encontrados neste catálogo.`, actions: [{ label: 'Marcar como Esgotados', onClick: () => handleInactivateMissing(true), primary: true }, { label: 'Manter Inalterado', onClick: () => handleInactivateMissing(false), primary: false }] },
          { show: showResetConfirm, icon: <Trash2 size={32} className="text-rose-500" />, bg: 'bg-rose-50 border-rose-100', title: 'Resetar Catálogo', desc: `Excluir todos os produtos ${selectedBrandId ? 'desta marca' : ''}? Não pode ser desfeito.`, actions: [{ label: isResetting ? 'Excluindo...' : 'Sim, Excluir Tudo', onClick: handleResetCatalog, primary: true }, { label: 'Cancelar', onClick: () => setShowResetConfirm(false), primary: false }] },
        ].map((modal, i) => modal.show && (
          <div key={i} className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
            <motion.div initial={{ opacity: 0, scale: 0.95, y: 10 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: 0.95 }}
              className="bg-white rounded-2xl max-w-sm w-full p-6 shadow-2xl space-y-4 text-center">
              <div className={`w-14 h-14 rounded-xl flex items-center justify-center mx-auto border ${modal.bg}`}>{modal.icon}</div>
              <div><h2 className="text-base font-black text-slate-900">{modal.title}</h2><p className="text-xs text-slate-500 mt-1">{modal.desc}</p></div>
              <div className="flex flex-col gap-2">
                {modal.actions.map((a, j) => (
                  <button key={j} onClick={a.onClick} className={`w-full py-2.5 rounded-xl text-xs font-black uppercase tracking-wide transition-all ${a.primary ? 'bg-rose-500 text-white hover:bg-rose-600 shadow-lg' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>{a.label}</button>
                ))}
              </div>
            </motion.div>
          </div>
        ))}

        {(showPriceAlert || showUnregisteredAlert || showSyncReport) && (
          <div className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm flex items-center justify-center p-4 z-50">
            <motion.div initial={{ opacity: 0, scale: 0.95 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.95 }}
              className="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl flex flex-col max-h-[80vh]">
              <div className="flex items-center gap-3 mb-4">
                <div className="w-9 h-9 bg-blue-50 rounded-lg flex items-center justify-center"><AlertCircle size={18} className="text-blue-500" /></div>
                <h2 className="text-sm font-black text-slate-900">
                  {showPriceAlert ? `Mudanças de Preço (${priceChanges.length})` : showUnregisteredAlert ? `Cadastrados Automaticamente (${unregisteredSkus.length})` : 'Relatório de Sincronização'}
                </h2>
              </div>

              {showUnregisteredAlert && (
                <p className="text-[10px] text-slate-400 font-medium -mt-2 mb-3">Esses produtos não existiam no catálogo e foram cadastrados a partir do arquivo. Vá em <b>Pendências</b> pra adicionar imagem e categoria.</p>
              )}

              <div className="flex-1 overflow-y-auto space-y-1.5 mb-4">
                {showPriceAlert && priceChanges.map((pc, i) => (
                  <div key={i} className="flex justify-between items-center px-3 py-2 bg-slate-50 rounded-lg border border-slate-100">
                    <span className="text-[10px] font-black text-slate-500 uppercase">{pc.sku}</span>
                    <div className="flex items-center gap-2"><span className="text-[10px] text-slate-300 line-through">R$ {pc.old.toFixed(2)}</span><span className="text-xs font-black text-primary">R$ {pc.new.toFixed(2)}</span></div>
                  </div>
                ))}
                {showUnregisteredAlert && unregisteredSkus.map((item, i) => (
                  <div key={i} className="flex justify-between items-center px-3 py-2 bg-slate-50 rounded-lg border border-slate-100">
                    <span className="text-[10px] font-black text-slate-700 uppercase">{item.sku}</span>
                    <span className="text-[9px] font-black bg-slate-100 text-slate-400 px-2 py-0.5 rounded-md">QTD: {item.qtd}</span>
                  </div>
                ))}
                {showSyncReport && (
                  <div className="space-y-3">
                    {failedUploadItems.length > 0 && (
                      <div>
                        <p className="text-[9px] font-black text-rose-600 uppercase tracking-widest mb-1">Itens que não subiram ({failedUploadItems.length})</p>
                        <div className="space-y-1">
                          {failedUploadItems.map((f, i) => (
                            <div key={i} className="px-3 py-2 bg-rose-50 border border-rose-100 rounded-lg text-[10px]">
                              <p className="font-black text-rose-800">{f.sku}{f.nome ? ` — ${f.nome}` : ''}</p>
                              <p className="text-[9px] text-rose-600 mt-0.5">{f.reason}</p>
                            </div>
                          ))}
                        </div>
                      </div>
                    )}
                    {outOfStockSkus.length > 0 && <div><p className="text-[9px] font-black text-rose-500 uppercase tracking-widest mb-1">Esgotados ({outOfStockSkus.length})</p>{outOfStockSkus.map((s, i) => <div key={i} className="px-3 py-1.5 bg-rose-50 rounded-lg text-[10px] font-bold text-rose-800">{s.nome}</div>)}</div>}
                    {lastUnitsSkus.length > 0 && <div><p className="text-[9px] font-black text-amber-500 uppercase tracking-widest mb-1">Últimas Unidades ({lastUnitsSkus.length})</p>{lastUnitsSkus.map((s, i) => <div key={i} className="px-3 py-1.5 bg-amber-50 rounded-lg text-[10px] font-bold text-amber-800">{s.nome}</div>)}</div>}
                    {unregisteredSkus.length > 0 && <div><p className="text-[9px] font-black text-slate-400 uppercase tracking-widest mb-1">Cadastrados Automaticamente ({unregisteredSkus.length})</p>{unregisteredSkus.map((s, i) => <div key={i} className="px-3 py-1.5 bg-slate-50 rounded-lg text-[10px] font-bold text-slate-600">{s.sku} — QTD: {s.qtd}</div>)}</div>}
                    {failedUploadItems.length === 0 && outOfStockSkus.length === 0 && lastUnitsSkus.length === 0 && unregisteredSkus.length === 0 && <p className="text-xs text-slate-300 text-center py-4">Nenhuma alteração detectada.</p>}
                  </div>
                )}
              </div>

              <div className="flex gap-2">
                {showUnregisteredAlert && (
                  <button onClick={() => { setShowUnregisteredAlert(false); setShowSyncReport(true); }}
                    className="flex-1 py-2 bg-slate-100 text-slate-600 rounded-lg text-xs font-bold hover:bg-slate-200 transition-all">Ver Relatório</button>
                )}
                <button
                  onClick={() => {
                    if (showPriceAlert && failedUploadItems.length > 0) {
                      setShowPriceAlert(false);
                      setPriceChanges([]);
                      setShowSyncReport(true);
                      return;
                    }
                    setShowPriceAlert(false);
                    setPriceChanges([]);
                    setShowUnregisteredAlert(false);
                    setShowSyncReport(false);
                    setLastUnitsSkus([]);
                    setOutOfStockSkus([]);
                    setUnregisteredSkus([]);
                    setFailedUploadItems([]);
                  }}
                  className="flex-1 py-2 bg-primary text-white rounded-lg text-xs font-black hover:bg-primary/90 transition-all"
                >
                  {showSyncReport ? 'Fechar' : 'Entendido'}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

    </motion.div>
  );
}

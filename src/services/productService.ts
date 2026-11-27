import { supabase } from "../integrations/supabaseClient";
import { Product } from "../types";
import { decodeHtmlEntities } from "../utils/text";

export async function fetchAllProductsPaged(
  companyId: string,
  options?: { brandId?: string | null; select?: string; orderBy?: string }
): Promise<{ data: any[]; error: any }> {
  if (!supabase) {
    return { data: [], error: new Error("Supabase não inicializado.") };
  }

  const pageSize = 1000;
  const selectCols = options?.select || "*";
  const allRows: any[] = [];
  let from = 0;

  while (true) {
    let query = supabase
      .from("products")
      .select(selectCols)
      .eq("company_id", companyId);

    if (options?.brandId) {
      query = query.eq("brand_id", options.brandId);
    }
    if (options?.orderBy) {
      query = query.order(options.orderBy);
    }

    const { data, error } = await query.range(from, from + pageSize - 1);
    if (error) {
      return { data: allRows, error };
    }
    const batch = data || [];
    allRows.push(...batch);
    if (batch.length < pageSize) break;
    from += pageSize;
  }

  return { data: allRows, error: null };
}

export async function getProducts(companyId: string): Promise<Product[]> {
  if (!supabase) {
    console.error("Supabase não inicializado.");
    return [];
  }

  // Busca produtos (paginado para não limitar em 1000), marcas e categorias separadamente
  const [productsRes, brandsRes, categoriesRes] = await Promise.all([
    fetchAllProductsPaged(companyId, { orderBy: "nome" }),
    supabase.from("brands").select("id, name, margin_percentage").eq("company_id", companyId),
    supabase.from("categories").select("id, nome").eq("company_id", companyId)
  ]);

  if (productsRes.error) {
    console.error("Erro ao buscar produtos:", productsRes.error);
    return [];
  }

  const products = productsRes.data || [];
  const brands = brandsRes.data || [];
  const categories = categoriesRes.data || [];
  const brandsMap = new Map(brands.map(b => [b.id, b]));
  const categoriesMap = new Map(categories.map(c => [c.id, c]));

  // Aplica a margem de preço se existir
  return products.map((item: any) => {
    const brand = brandsMap.get(item.brand_id);
    const category = categoriesMap.get(item.category_id);
    const margin = brand?.margin_percentage || 0;
    
    const finalPrice = margin > 0 
      ? item.preco_unitario * (1 + margin / 100) 
      : item.preco_unitario;
      
    const finalBoxPrice = margin > 0 && item.preco_box
      ? item.preco_box * (1 + margin / 100)
      : item.preco_box;

    const decodedVariationsFlat = item.variacoes_flat
      ? item.variacoes_flat.map((v: any) => ({
          ...v,
          nome: decodeHtmlEntities(v.nome)
        }))
      : item.variacoes_flat;

    return {
      ...item,
      nome: decodeHtmlEntities(item.nome),
      base_price: item.preco_unitario,
      base_box_price: item.preco_box,
      preco_unitario: finalPrice,
      preco_box: finalBoxPrice,
      brand_nome: decodeHtmlEntities(brand?.name),
      categoria_nome: decodeHtmlEntities(category?.nome),
      margin_percentage: margin,
      variacoes_flat: decodedVariationsFlat
    };
  });
}


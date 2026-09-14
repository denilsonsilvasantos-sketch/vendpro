import { useState, useEffect, useCallback, useRef } from 'react';
import { supabase } from '../integrations/supabaseClient';
import { ActiveCart } from '../types';

export interface AppNotification {
  id: string;
  type: 'order' | 'cart';
  order_id?: string;
  customer_id?: string;
  client_name: string;
  client_empresa?: string;
  client_whatsapp?: string;
  seller_id?: string;
  total: number;
  product_count?: number;
  brand_name?: string;
  cart_items?: any[];
  created_at: string;
  read: boolean;
}

const STORAGE_KEY = 'vendpro_notif_seen_at';

function getSeenAt(): string {
  return localStorage.getItem(STORAGE_KEY) || new Date(0).toISOString();
}

/**
 * Som de notificação.
 * Para pedidos: Chime audível de 4 notas ascendentes (C5 -> E5 -> G5 -> C6).
 * Para carrinhos: Silencioso por padrão para evitar spam sonoro no vendedor.
 */
export function playNotificationSound(type: 'order' | 'cart' = 'order') {
  if (type === 'cart') return; // Silenciar carrinhos para não tirar foco de pedidos reais

  try {
    const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;

    const tones = [
      { freq: 523.25, time: 0, duration: 0.12 },     // C5
      { freq: 659.25, time: 0.11, duration: 0.12 },    // E5
      { freq: 783.99, time: 0.22, duration: 0.14 },    // G5
      { freq: 1046.50, time: 0.35, duration: 0.45 },   // C6
    ];

    tones.forEach(({ freq, time, duration }) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(freq, now + time);
      gain.gain.setValueAtTime(0.35, now + time);
      gain.gain.exponentialRampToValueAtTime(0.001, now + time + duration);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + time);
      osc.stop(now + time + duration);
    });
  } catch (_) {
    // Audio might be restricted until user interacts with the page
  }
}

export function useNotifications(companyId: string | null, role?: string | null, sellerId?: string | null) {
  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [activeCarts, setActiveCarts] = useState<ActiveCart[]>([]);
  const [latestToast, setLatestToast] = useState<AppNotification | null>(null);
  const [unreadCount, setUnreadCount] = useState(0);

  const orderChannelRef = useRef<any>(null);
  const orderBroadcastRef = useRef<any>(null);
  const cartChannelRef = useRef<any>(null);
  const notifiedOrderIdsRef = useRef<Set<string>>(new Set());

  const enabled = role === 'seller' || role === 'company';
  const cartsStorageKey = companyId ? `vendpro_active_carts_${companyId}` : 'vendpro_active_carts';

  // Load active carts from storage
  const loadSavedCarts = useCallback(() => {
    if (!companyId) return;
    try {
      const saved = localStorage.getItem(cartsStorageKey);
      if (saved) {
        const parsed: ActiveCart[] = JSON.parse(saved);
        // Filter out carts older than 48 hours
        const valid = parsed.filter(c => Date.now() - new Date(c.updated_at).getTime() < 48 * 3600 * 1000);
        if (role === 'seller' && sellerId) {
          setActiveCarts(valid.filter(c => !c.seller_id || c.seller_id === sellerId));
        } else {
          setActiveCarts(valid);
        }
      }
    } catch (_) {}
  }, [companyId, cartsStorageKey, role, sellerId]);

  const loadRecent = useCallback(async () => {
    if (!supabase || !companyId || !enabled) return;

    loadSavedCarts();

    let query = supabase
      .from('orders')
      .select('*, customer:customers!customer_id (nome, nome_empresa, whatsapp, seller_id)')
      .eq('company_id', companyId)
      .order('created_at', { ascending: false })
      .limit(30);

    if (role === 'seller' && sellerId) {
      query = query.eq('seller_id', sellerId);
    }

    const { data } = await query;
    if (!data) return;

    const seenAt = getSeenAt();
    const mapped: AppNotification[] = data.map((o: any) => {
      if (o.id) notifiedOrderIdsRef.current.add(o.id);
      return {
        id: o.id,
        type: 'order',
        order_id: o.id,
        customer_id: o.customer_id,
        client_name: o.customer?.nome || o.customer?.nome_empresa || o.client_name || 'Cliente',
        client_empresa: o.customer?.nome_empresa,
        client_whatsapp: o.customer?.whatsapp,
        seller_id: o.seller_id,
        total: Number(o.total || 0),
        created_at: o.created_at,
        read: o.created_at <= seenAt,
      };
    });

    setNotifications(mapped);
    setUnreadCount(mapped.filter(n => !n.read).length);
  }, [companyId, role, sellerId, enabled, loadSavedCarts]);

  const addOrderNotification = useCallback((order: any, shouldAlert = true) => {
    if (!order?.id) return;

    // Deduplicate so we don't alert twice for the same order
    const isAlreadyNotified = notifiedOrderIdsRef.current.has(order.id);
    notifiedOrderIdsRef.current.add(order.id);

    const clientName = order.client_name || 
      order.customer?.nome || 
      order.customer?.nome_empresa || 
      order.client_empresa || 
      'Novo Cliente';

    const notif: AppNotification = {
      id: order.id,
      type: 'order',
      order_id: order.id,
      customer_id: order.customer_id,
      client_name: clientName,
      client_empresa: order.customer?.nome_empresa || order.client_empresa,
      client_whatsapp: order.customer?.whatsapp || order.client_whatsapp,
      seller_id: order.seller_id,
      total: Number(order.total || 0),
      created_at: order.created_at || new Date().toISOString(),
      read: false,
    };

    setNotifications(prev => {
      const filtered = prev.filter(n => n.id !== notif.id);
      return [notif, ...filtered].slice(0, 40);
    });

    // Remove from active carts if this customer had one open
    const targetCustomerId = order.customer_id;
    if (targetCustomerId) {
      setActiveCarts(prev => {
        const next = prev.filter(c => c.customer_id !== targetCustomerId);
        localStorage.setItem(cartsStorageKey, JSON.stringify(next));
        return next;
      });
    }

    if (shouldAlert && !isAlreadyNotified) {
      setUnreadCount(prev => prev + 1);
      setLatestToast(notif);
      playNotificationSound('order');

      if ('Notification' in window && Notification.permission === 'granted') {
        try {
          new Notification('🛍 NOVO PEDIDO RECEBIDO!', {
            body: `${notif.client_name} — Total: R$ ${notif.total.toFixed(2)}`,
            icon: '/pwa-192x192.png',
            badge: '/pwa-192x192.png',
            tag: `order-${order.id}`,
            requireInteraction: true
          });
        } catch (_) {}
      }
    }
  }, [cartsStorageKey]);

  // Handle active carts purely as background tracker without interrupting orders
  const addCartNotification = useCallback((cartPayload: ActiveCart) => {
    if (role === 'seller' && sellerId && cartPayload.seller_id && cartPayload.seller_id !== sellerId) {
      return;
    }

    // Update active carts state and storage for the Cart Tracker Modal / Counter
    setActiveCarts(prev => {
      let next = prev.filter(c => c.customer_id !== cartPayload.customer_id);
      if (cartPayload.item_count > 0) {
        next = [cartPayload, ...next];
      }
      localStorage.setItem(cartsStorageKey, JSON.stringify(next));
      return next;
    });

    // NOTE: Carts deliberately do NOT overwrite order toasts, do NOT increment unreadCount,
    // and do NOT play loud sounds, adhering to user instruction that the system was
    // overly focused on carts and failing to notify real orders.
  }, [cartsStorageKey, role, sellerId]);

  useEffect(() => {
    if (!enabled || !companyId) return;
    loadRecent();
  }, [loadRecent, enabled, companyId]);

  useEffect(() => {
    if (!supabase || !companyId || !enabled) return;

    // 1. Instant Realtime Broadcast for New Orders (0ms latency)
    orderBroadcastRef.current = supabase
      .channel(`company-orders-broadcast-${companyId}`)
      .on('broadcast', { event: 'order_created' }, (event) => {
        if (event?.payload) {
          const order = event.payload;
          if (role === 'seller' && sellerId && order.seller_id && order.seller_id !== sellerId) return;
          addOrderNotification(order, true);
        }
      })
      .subscribe();

    // 2. Postgres Changes Listener on `orders` table
    orderChannelRef.current = supabase
      .channel(`notifications-orders-${companyId}-${sellerId || 'all'}`)
      .on('postgres_changes', {
        event: 'INSERT',
        schema: 'public',
        table: 'orders',
        filter: `company_id=eq.${companyId}`,
      }, async (payload) => {
        const order = payload.new;
        if (role === 'seller' && sellerId && order.seller_id && order.seller_id !== sellerId) return;

        // Enrich customer info if needed
        if (order.customer_id && (!order.client_name || !order.customer?.whatsapp) && supabase) {
          try {
            const { data: cust } = await supabase
              .from('customers')
              .select('nome, nome_empresa, whatsapp')
              .eq('id', order.customer_id)
              .maybeSingle();
            if (cust) {
              order.client_name = order.client_name || cust.nome || cust.nome_empresa;
              order.client_empresa = cust.nome_empresa;
              order.client_whatsapp = cust.whatsapp;
            }
          } catch (_) {}
        }
        addOrderNotification(order, true);
      })
      .subscribe();

    // 3. Resilient Polling Fallback: checks for new orders every 15 seconds
    // to guarantee no order is ever missed due to connection drops or WebSocket reconnects
    const pollTimer = setInterval(async () => {
      try {
        if (!supabase) return;
        let q = supabase
          .from('orders')
          .select('*, customer:customers!customer_id (nome, nome_empresa, whatsapp, seller_id)')
          .eq('company_id', companyId)
          .order('created_at', { ascending: false })
          .limit(8);

        if (role === 'seller' && sellerId) {
          q = q.eq('seller_id', sellerId);
        }

        const { data } = await q;
        if (data && data.length > 0) {
          data.forEach((o: any) => {
            if (!notifiedOrderIdsRef.current.has(o.id)) {
              // Check if order was created in the last 15 minutes
              const ageMs = Date.now() - new Date(o.created_at).getTime();
              const isRecent = ageMs < 15 * 60 * 1000;
              addOrderNotification(o, isRecent);
            }
          });
        }
      } catch (_) {}
    }, 15000);

    // 4. Listen for active carts realtime events
    cartChannelRef.current = supabase
      .channel(`company-active-carts-${companyId}`)
      .on('broadcast', { event: 'cart_activity' }, (event) => {
        if (event?.payload) {
          addCartNotification(event.payload);
        }
      })
      .on('broadcast', { event: 'cart_cleared' }, (event) => {
        if (event?.payload?.customer_id) {
          setActiveCarts(prev => {
            const next = prev.filter(c => c.customer_id !== event.payload.customer_id);
            localStorage.setItem(cartsStorageKey, JSON.stringify(next));
            return next;
          });
        }
      })
      .subscribe();

    return () => {
      clearInterval(pollTimer);
      if (supabase) {
        if (orderBroadcastRef.current) supabase.removeChannel(orderBroadcastRef.current);
        if (orderChannelRef.current) supabase.removeChannel(orderChannelRef.current);
        if (cartChannelRef.current) supabase.removeChannel(cartChannelRef.current);
      }
    };
  }, [companyId, role, sellerId, enabled, addOrderNotification, addCartNotification, cartsStorageKey]);

  const markAllRead = useCallback(() => {
    localStorage.setItem(STORAGE_KEY, new Date().toISOString());
    setNotifications(prev => prev.map(n => ({ ...n, read: true })));
    setUnreadCount(0);
  }, []);

  const dismissToast = useCallback(() => {
    setLatestToast(null);
  }, []);

  const removeActiveCart = useCallback((customerId: string) => {
    setActiveCarts(prev => {
      const next = prev.filter(c => c.customer_id !== customerId);
      localStorage.setItem(cartsStorageKey, JSON.stringify(next));
      return next;
    });
  }, [cartsStorageKey]);

  async function requestBrowserPermission() {
    if (!('Notification' in window)) return 'not-supported';
    if (Notification.permission === 'granted') return 'granted';
    const result = await Notification.requestPermission();
    return result;
  }

  return {
    notifications,
    activeCarts,
    latestToast,
    dismissToast,
    unreadCount,
    markAllRead,
    removeActiveCart,
    requestBrowserPermission,
    reload: loadRecent
  };
}

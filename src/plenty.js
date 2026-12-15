const BARE_NAME = "plissee nach maß";
const PROP_SHOPIFY_ORDER_ID = 7;
const ITEM_PROP_VARIANT_ID = 17;
const DAYS_BACK = 4;
const MAX_NAME = 250;

export function buildItemName(line) {
  const attrs = {};
  (line.customAttributes || []).forEach((a) => {
    attrs[a.key] = a.value;
  });
  const variantTitle = line.variantTitle || "";
  const supplier = attrs["_Lieferant"] || "";
  const segs = supplier ? supplier.split(" · ").map((s) => s.trim()).filter(Boolean) : [];
  const sizeIdx = segs.findIndex((s) => /×/.test(s) && /cm/i.test(s));
  let head = "", mid = [], tail = [];
  if (segs.length) {
    head = segs[0];
    if (sizeIdx > 0) {
      mid = segs.slice(1, sizeIdx);
      tail = segs.slice(sizeIdx + 1);
    } else {
      mid = segs.slice(1);
    }
  }
  const parts = ["Plissee nach Maß"];
  if (head) parts.push(head);
  if (variantTitle) parts.push(variantTitle);
  if (mid.length) parts.push(mid.join(" · "));
  if (tail.length) parts.push(tail.join(" · "));
  if (!supplier) {
    ["Schiene", "Klemmträger", "Montage"].forEach((k) => {
      if (attrs[k]) parts.push(k + " " + attrs[k]);
    });
  }
  return parts.join(" - ").slice(0, MAX_NAME);
}

async function plentyLogin(env) {
  const res = await fetch(env.PLENTY_URL.replace(/\/+$/, "") + "/rest/login", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ username: env.PLENTY_USER, password: env.PLENTY_PASS })
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.accessToken) throw new Error("Plenty-Anmeldung " + res.status);
  return j.accessToken;
}

function sinceIso(now) {
  const d = new Date(now - DAYS_BACK * 864e5);
  const p = (n) => String(n).padStart(2, "0");
  return d.getUTCFullYear() + "-" + p(d.getUTCMonth() + 1) + "-" + p(d.getUTCDate()) + "T00:00:00+00:00";
}

export async function syncPlentyOrders(env, loadShopifyOrder, opts) {
  const o = opts || {};
  if (!env.PLENTY_URL || !env.PLENTY_USER || !env.PLENTY_PASS) return { status: "nicht eingerichtet" };
  const base = env.PLENTY_URL.replace(/\/+$/, "");
  const token = await plentyLogin(env);
  const h = { Authorization: "Bearer " + token, "Content-Type": "application/json" };
  const url = base + "/rest/orders?itemsPerPage=100&page=1&with[]=orderItems&with[]=orderItems.properties&with[]=properties&createdAtFrom=" + encodeURIComponent(sinceIso(o.now || Date.now()));
  const res = await fetch(url, { headers: h });
  if (!res.ok) throw new Error("Plenty-Aufträge " + res.status);
  const list = (await res.json()).entries || [];
  const importStatus = Number(env.PLENTY_IMPORT_STATUS || 4);
  const targetStatus = env.PLENTY_PLISSEE_STATUS ? Number(env.PLENTY_PLISSEE_STATUS) : null;
  const result = { geprueft: list.length, offen: 0, geaendert: 0, statusGesetzt: 0, uebersprungen: 0, fehler: [], plan: [] };
  for (const order of list) {
    const bare = (order.orderItems || []).filter((it) => it.typeId === 9 && String(it.orderItemName || "").trim().toLowerCase() === BARE_NAME);
    if (!bare.length) continue;
    result.offen += bare.length;
    const prop = (order.properties || []).find((p) => p.typeId === PROP_SHOPIFY_ORDER_ID);
    if (!prop || !/^\d+$/.test(String(prop.value))) {
      result.uebersprungen += bare.length;
      continue;
    }
    try {
      const lines = await loadShopifyOrder(String(prop.value));
      const plissee = (lines || []).filter((l) => String(l.title || "").trim().toLowerCase() === BARE_NAME);
      const updates = [];
      for (const it of bare) {
        const vp = (it.properties || []).find((p) => p.typeId === ITEM_PROP_VARIANT_ID);
        let line = vp ? plissee.find((l) => String(l.lineItemId || "") === String(vp.value)) : null;
        if (!line && bare.length === 1 && plissee.length === 1) line = plissee[0];
        if (!line) {
          result.uebersprungen++;
          continue;
        }
        updates.push({ id: it.id, orderItemName: buildItemName(line) });
      }
      if (!updates.length) continue;
      const setStatus = targetStatus !== null && Number(order.statusId) === importStatus;
      result.plan.push({ orderId: order.id, updates, status: setStatus ? targetStatus : null });
      if (o.dryRun) continue;
      const put = await fetch(base + "/rest/orders/" + order.id, { method: "PUT", headers: h, body: JSON.stringify({ orderItems: updates }) });
      if (!put.ok) throw new Error("Plenty-Änderung " + put.status + " " + (await put.text()).slice(0, 120));
      result.geaendert += updates.length;
      if (setStatus) {
        const st = await fetch(base + "/rest/orders/" + order.id, { method: "PUT", headers: h, body: JSON.stringify({ statusId: targetStatus }) });
        if (!st.ok) throw new Error("Plenty-Status " + st.status + " " + (await st.text()).slice(0, 120));
        result.statusGesetzt++;
      }
    } catch (e) {
      result.fehler.push(order.id + ": " + String(e.message || e).slice(0, 140));
    }
  }
  return result;
}

const TRACK_DAYS_BACK = 5;

function trackingSinceIso(now) {
  const d = new Date(now - TRACK_DAYS_BACK * 864e5);
  const p = (n) => String(n).padStart(2, "0");
  return d.getUTCFullYear() + "-" + p(d.getUTCMonth() + 1) + "-" + p(d.getUTCDate()) + "T00:00:00+00:00";
}

export async function syncPlentyTracking(env, fulfillInShopify, opts) {
  const o = opts || {};
  if (!env.PLENTY_URL || !env.PLENTY_USER || !env.PLENTY_PASS) return { status: "nicht eingerichtet" };
  const base = env.PLENTY_URL.replace(/\/+$/, "");
  const token = await plentyLogin(env);
  const h = { Authorization: "Bearer " + token };
  const result = { geprueft: 0, ohneNummer: 0, ohneShopify: 0, angelegt: 0, schonErledigt: 0, fehler: [], plan: [] };
  for (let page = 1; page <= 5; page++) {
    const url = base + "/rest/orders?itemsPerPage=100&page=" + page + "&statusFrom=7&statusTo=7.99&with[]=shippingPackages&with[]=properties&updatedAtFrom=" + encodeURIComponent(trackingSinceIso(o.now || Date.now()));
    const res = await fetch(url, { headers: h });
    if (!res.ok) throw new Error("Plenty-Versandaufträge " + res.status);
    const body = await res.json();
    const list = body.entries || [];
    for (const order of list) {
      if (order.typeId !== 1) continue;
      result.geprueft++;
      const prop = (order.properties || []).find((p) => p.typeId === PROP_SHOPIFY_ORDER_ID);
      if (!prop || !/^\d+$/.test(String(prop.value))) {
        result.ohneShopify++;
        continue;
      }
      const numbers = [...new Set((order.shippingPackages || []).map((p) => String(p.packageNumber || "").trim()).filter(Boolean))];
      if (!numbers.length) {
        result.ohneNummer++;
        continue;
      }
      try {
        const r = await fulfillInShopify(String(prop.value), numbers, !!o.dryRun);
        if (r === "angelegt") result.angelegt++;
        else if (r === "schon erledigt") result.schonErledigt++;
        else result.plan.push({ orderId: order.id, shopify: String(prop.value), numbers, aktion: r });
      } catch (e) {
        result.fehler.push(order.id + ": " + String(e.message || e).slice(0, 160));
      }
    }
    if (body.isLastPage !== false || list.length < 100) break;
  }
  return result;
}

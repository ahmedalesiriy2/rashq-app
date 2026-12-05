const express = require("express");
const cors = require("cors");

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const SMM_API_URL = process.env.SMM_API_URL || "https://justanotherpanel.com/api/v2";
const SMM_API_KEY = process.env.SMM_API_KEY || "";
const PROFIT_MARGIN = 0.05; // هامش الربح الثابت: 5%

const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "";
const ADMIN_SECRET = process.env.ADMIN_SECRET || "";

// استدعاء واجهة المزوّد JAP
async function callJapApi(paramsObj) {
  if (!SMM_API_KEY) {
    throw new Error("مفتاح SMM_API_KEY غير مضبوط في متغيرات البيئة على الخادم");
  }

  const formBody = new URLSearchParams({
    key: SMM_API_KEY,
    ...paramsObj
  });

  const response = await fetch(SMM_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: formBody.toString()
  });

  if (!response.ok) {
    throw new Error(`فشل الاتصال بواجهة المزوّد (HTTP ${response.status})`);
  }

  return response.json();
}

// استدعاء جداول Supabase عبر REST API
async function supabaseRequest(table, { method = "GET", query = "", body = null, prefer = "return=representation" } = {}) {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
    throw new Error("إعدادات SUPABASE_URL أو SUPABASE_SECRET_KEY غير مضبوطة في متغيرات البيئة");
  }

  const url = `${SUPABASE_URL}/rest/v1/${table}${query ? `?${query}` : ""}`;
  const headers = {
    apikey: SUPABASE_SECRET_KEY,
    Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
    "Content-Type": "application/json",
    Prefer: prefer
  };

  const response = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });

  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }

  if (!response.ok) {
    const msg = typeof data === "object" && data?.message ? data.message : `خطأ في قاعدة البيانات (HTTP ${response.status})`;
    throw new Error(msg);
  }

  return data;
}

// جلب أو إنشاء حساب العميل باسم المستخدم
async function getOrCreateCustomer(rawUsername) {
  const username = String(rawUsername || "").trim().toLowerCase();
  if (!username || username.length < 2) {
    throw new Error("يرجى إدخال اسم مستخدم صحيح (حرفان على الأقل)");
  }

  const existing = await supabaseRequest("customers", {
    method: "GET",
    query: `username=eq.${encodeURIComponent(username)}&select=*&limit=1`
  });

  if (Array.isArray(existing) && existing.length > 0) {
    return existing[0];
  }

  const created = await supabaseRequest("customers", {
    method: "POST",
    body: [{ username, balance: 0 }]
  });

  return Array.isArray(created) ? created[0] : created;
}

// جلب خدمة محددة من المزوّد لحساب السعر بدقة على السيرفر
async function findServiceById(serviceId) {
  const rawServices = await callJapApi({ action: "services" });
  if (!Array.isArray(rawServices)) {
    throw new Error(rawServices?.error || "تعذر جلب قائمة الخدمات من المزوّد");
  }
  return rawServices.find((s) => Number(s.service) === Number(serviceId)) || null;
}

app.get("/", (req, res) => {
  res.json({
    ok: true,
    platform: "Rashq SMM Backend",
    provider: "JustAnotherPanel (JAP)",
    databaseConnected: Boolean(SUPABASE_URL && SUPABASE_SECRET_KEY),
    profitMargin: `${PROFIT_MARGIN * 100}%`
  });
});

// دخول أو إنشاء حساب عميل وإرجاع رصيده وطلباته وطلبات الشحن
app.post("/api/auth/login", async (req, res) => {
  try {
    const customer = await getOrCreateCustomer(req.body?.username);
    const [orders, topups] = await Promise.all([
      supabaseRequest("orders", {
        method: "GET",
        query: `customer_id=eq.${customer.id}&order=created_at.desc&limit=30`
      }),
      supabaseRequest("topups", {
        method: "GET",
        query: `customer_id=eq.${customer.id}&order=created_at.desc&limit=30`
      })
    ]);

    res.json({
      customer,
      orders: orders || [],
      topups: topups || []
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// جلب بيانات محفظة العميل
app.get("/api/wallet/:username", async (req, res) => {
  try {
    const customer = await getOrCreateCustomer(req.params.username);
    const [orders, topups] = await Promise.all([
      supabaseRequest("orders", {
        method: "GET",
        query: `customer_id=eq.${customer.id}&order=created_at.desc&limit=30`
      }),
      supabaseRequest("topups", {
        method: "GET",
        query: `customer_id=eq.${customer.id}&order=created_at.desc&limit=30`
      })
    ]);

    res.json({
      customer,
      orders: orders || [],
      topups: topups || []
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// إرسال طلب شحن رصيد (يبقى pending لحين الموافقة)
app.post("/api/topup", async (req, res) => {
  try {
    const { username, amount, method, reference_note } = req.body || {};
    const numericAmount = Number(amount);

    if (!username || !Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ error: "يرجى إدخال اسم المستخدم ومبلغ شحن أكبر من صفر" });
    }

    const customer = await getOrCreateCustomer(username);
    const createdTopup = await supabaseRequest("topups", {
      method: "POST",
      body: [
        {
          customer_id: customer.id,
          amount: Number(numericAmount.toFixed(4)),
          method: String(method || "manual").trim(),
          reference_note: reference_note ? String(reference_note).trim() : null,
          status: "pending"
        }
      ]
    });

    res.json({
      message: "تم تسجيل طلب الشحن بانتظار المراجعة والتأكيد",
      topup: Array.isArray(createdTopup) ? createdTopup[0] : createdTopup
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// اعتماد طلب شحن وإضافة المبلغ إلى رصيد العميل (يتطلب ADMIN_SECRET إن وُجد)
app.post("/api/admin/topup/approve", async (req, res) => {
  try {
    const providedSecret = req.headers["x-admin-secret"] || req.body?.adminSecret;
    if (ADMIN_SECRET && providedSecret !== ADMIN_SECRET) {
      return res.status(401).json({ error: "غير مصرح بتنفيذ هذا الإجراء" });
    }

    const { topupId } = req.body || {};
    if (!topupId) {
      return res.status(400).json({ error: "يرجى إرسال topupId" });
    }

    const topups = await supabaseRequest("topups", {
      method: "GET",
      query: `id=eq.${encodeURIComponent(topupId)}&select=*&limit=1`
    });

    const topup = Array.isArray(topups) ? topups[0] : null;
    if (!topup) {
      return res.status(404).json({ error: "طلب الشحن غير موجود" });
    }
    if (topup.status === "approved") {
      return res.status(400).json({ error: "تم اعتماد طلب الشحن مسبقاً" });
    }

    const customers = await supabaseRequest("customers", {
      method: "GET",
      query: `id=eq.${topup.customer_id}&select=*&limit=1`
    });
    const customer = Array.isArray(customers) ? customers[0] : null;
    if (!customer) {
      return res.status(404).json({ error: "العميل غير موجود" });
    }

    const updatedTopups = await supabaseRequest("topups", {
      method: "PATCH",
      query: `id=eq.${topup.id}&status=eq.pending`,
      body: { status: "approved" }
    });

    if (!Array.isArray(updatedTopups) || updatedTopups.length === 0) {
      return res.status(409).json({ error: "تعذر اعتماد الطلب أو تمت معالجته بالفعل" });
    }

    const currentBalance = Number(customer.balance) || 0;
    const newBalance = Number((currentBalance + Number(topup.amount)).toFixed(4));

    const updatedCustomers = await supabaseRequest("customers", {
      method: "PATCH",
      query: `id=eq.${customer.id}`,
      body: { balance: newBalance }
    });

    res.json({
      message: "تم اعتماد الشحن وتحديث رصيد العميل بنجاح",
      topup: updatedTopups[0],
      customer: Array.isArray(updatedCustomers) ? updatedCustomers[0] : updatedCustomers
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get("/api/services", async (req, res) => {
  try {
    const rawServices = await callJapApi({ action: "services" });

    if (!Array.isArray(rawServices)) {
      return res.status(400).json({ error: rawServices.error || "استجابة غير متوقعة من المزوّد" });
    }

    const services = rawServices.map((srv) => {
      const providerRate = Number(srv.rate) || 0;
      const sellRate = Number((providerRate * (1 + PROFIT_MARGIN)).toFixed(6));
      return {
        id: Number(srv.service),
        name: srv.name,
        category: srv.category,
        type: srv.type,
        providerRate,
        sellRate,
        profitMargin: PROFIT_MARGIN,
        min: Number(srv.min) || 1,
        max: Number(srv.max) || 100000,
        refill: Boolean(srv.refill),
        cancel: Boolean(srv.cancel)
      };
    });

    res.json({ services });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post("/api/order", async (req, res) => {
  let customer = null;
  let finalCost = 0;
  let balanceDeducted = false;

  try {
    const { username, service, link, quantity } = req.body || {};
    const qty = Number(quantity);

    if (!username || !service || !link || !Number.isInteger(qty) || qty <= 0) {
      return res.status(400).json({ error: "يرجى إرسال username وservice وlink وquantity صحيحة" });
    }

    customer = await getOrCreateCustomer(username);
    const srv = await findServiceById(service);

    if (!srv) {
      return res.status(404).json({ error: "الخدمة المطلوبة غير موجودة" });
    }

    const minQty = Number(srv.min) || 1;
    const maxQty = Number(srv.max) || 100000000;
    if (qty < minQty || qty > maxQty) {
      return res.status(400).json({ error: `الكمية يجب أن تكون بين ${minQty} و ${maxQty}` });
    }

    const providerRate = Number(srv.rate) || 0;
    const baseCost = Number(((providerRate * qty) / 1000).toFixed(4));
    finalCost = Number((baseCost * (1 + PROFIT_MARGIN)).toFixed(4));

    const currentBalance = Number(customer.balance) || 0;
    if (currentBalance < finalCost) {
      return res.status(402).json({
        error: "رصيدك غير كافٍ لإتمام هذا الطلب",
        required: finalCost,
        balance: currentBalance
      });
    }

    const nextBalance = Number((currentBalance - finalCost).toFixed(4));
    const deductedRows = await supabaseRequest("customers", {
      method: "PATCH",
      query: `id=eq.${customer.id}&balance=gte.${finalCost}`,
      body: { balance: nextBalance }
    });

    if (!Array.isArray(deductedRows) || deductedRows.length === 0) {
      return res.status(409).json({ error: "تعذر خصم الرصيد، يرجى المحاولة مرة أخرى" });
    }

    balanceDeducted = true;
    customer = deductedRows[0];

    const japResponse = await callJapApi({
      action: "add",
      service: String(service),
      link: String(link).trim(),
      quantity: String(qty)
    });

    if (japResponse.error) {
      // إرجاع الرصيد للعميل إذا رفض المزوّد الطلب
      const refundedBalance = Number((Number(customer.balance) + finalCost).toFixed(4));
      await supabaseRequest("customers", {
        method: "PATCH",
        query: `id=eq.${customer.id}`,
        body: { balance: refundedBalance }
      });
      balanceDeducted = false;

      return res.status(400).json({
        error: japResponse.error,
        refunded: true,
        balance: refundedBalance
      });
    }

    const savedOrders = await supabaseRequest("orders", {
      method: "POST",
      body: [
        {
          customer_id: customer.id,
          provider_order_id: japResponse.order ? String(japResponse.order) : null,
          service_id: String(service),
          service_name: srv.name || null,
          link: String(link).trim(),
          quantity: qty,
          base_cost: baseCost,
          final_cost: finalCost,
          status: "submitted"
        }
      ]
    });

    res.json({
      orderId: japResponse.order,
      chargedAmount: finalCost,
      balance: nextBalance,
      order: Array.isArray(savedOrders) ? savedOrders[0] : savedOrders,
      providerResponse: japResponse
    });
  } catch (err) {
    if (balanceDeducted && customer) {
      try {
        const latest = await supabaseRequest("customers", {
          method: "GET",
          query: `id=eq.${customer.id}&select=balance&limit=1`
        });
        const latestBal = Array.isArray(latest) && latest[0] ? Number(latest[0].balance) : Number(customer.balance);
        await supabaseRequest("customers", {
          method: "PATCH",
          query: `id=eq.${customer.id}`,
          body: { balance: Number((latestBal + finalCost).toFixed(4)) }
        });
      } catch {
        // تجاهل خطأ الإرجاع الثانوي حتى لا يخفي الخطأ الأساسي
      }
    }
    res.status(500).json({ error: err.message });
  }
});

app.get("/api/status/:orderId", async (req, res) => {
  try {
    const data = await callJapApi({
      action: "status",
      order: req.params.orderId
    });
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Rashq server running on port ${PORT}`);
});

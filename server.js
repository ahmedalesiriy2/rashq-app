const express = require("express");
const cors = require("cors");
const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY;
const ADMIN_SECRET = process.env.ADMIN_SECRET;
const SMM_API_URL = process.env.SMM_API_URL || "https://justanotherpanel.com/api/v2";
const SMM_API_KEY = process.env.SMM_API_KEY;
const PROFIT_MARGIN = 1.05; // هامش ربح تلقائي 5%

if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
  console.error("Missing SUPABASE_URL or SUPABASE_SECRET_KEY environment variables.");
}

const supabase = createClient(SUPABASE_URL || "", SUPABASE_SECRET_KEY || "");

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(":")) return false;
  const [salt, originalHex] = storedHash.split(":");
  const derivedBuf = crypto.scryptSync(password, salt, 64);
  const originalBuf = Buffer.from(originalHex, "hex");
  if (derivedBuf.length !== originalBuf.length) return false;
  return crypto.timingSafeEqual(derivedBuf, originalBuf);
}

async function callProviderApi(params) {
  if (!SMM_API_KEY) {
    throw new Error("SMM_API_KEY is not configured on server");
  }
  const formBody = new URLSearchParams({
    key: SMM_API_KEY,
    ...params
  });

  const response = await fetch(SMM_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: formBody.toString()
  });

  const data = await response.json();
  if (!response.ok || data?.error) {
    throw new Error(data?.error || "Provider API request failed");
  }
  return data;
}

async function getCustomerWithHistory(username) {
  const { data: customer, error: custErr } = await supabase
    .from("customers")
    .select("id, username, balance, created_at")
    .eq("username", username)
    .single();

  if (custErr || !customer) {
    throw new Error(custErr?.message || "Customer not found");
  }

  const [{ data: orders, error: ordErr }, { data: topups, error: topErr }] = await Promise.all([
    supabase
      .from("orders")
      .select("*")
      .eq("username", username)
      .order("created_at", { ascending: false })
      .limit(100),
    supabase
      .from("topups")
      .select("*")
      .eq("username", username)
      .order("created_at", { ascending: false })
      .limit(100)
  ]);

  if (ordErr) throw new Error(ordErr.message);
  if (topErr) throw new Error(topErr.message);

  return {
    customer,
    orders: orders || [],
    topups: topups || []
  };
}

app.get("/", (req, res) => {
  res.json({ status: "ok", service: "rashq-backend" });
});

// تسجيل دخول أو إنشاء حساب جديد بكلمة مرور
app.post("/api/auth/login", async (req, res) => {
  try {
    const username = String(req.body?.username || "").trim();
    const password = String(req.body?.password || "");

    if (!username) {
      return res.status(400).json({ error: "اسم المستخدم أو البريد الإلكتروني مطلوب" });
    }
    if (!password || password.length < 4) {
      return res.status(400).json({ error: "يرجى إدخال كلمة مرور لا تقل عن 4 أحرف" });
    }

    const { data: existing, error: findErr } = await supabase
      .from("customers")
      .select("id, username, balance, password_hash, created_at")
      .eq("username", username)
      .maybeSingle();

    if (findErr) {
      return res.status(500).json({ error: findErr.message });
    }

    if (!existing) {
      const password_hash = hashPassword(password);
      const { error: insErr } = await supabase
        .from("customers")
        .insert([{ username, balance: 0, password_hash }]);

      if (insErr) {
        return res.status(500).json({ error: insErr.message });
      }
    } else {
      if (!existing.password_hash) {
        // حساب قديم أُنشئ قبل تفعيل كلمة المرور: نثبّت كلمة المرور الأولى له عند الدخول
        const password_hash = hashPassword(password);
        const { error: updErr } = await supabase
          .from("customers")
          .update({ password_hash })
          .eq("id", existing.id);

        if (updErr) {
          return res.status(500).json({ error: updErr.message });
        }
      } else if (!verifyPassword(password, existing.password_hash)) {
        return res.status(401).json({ error: "كلمة المرور غير صحيحة لهذا الحساب" });
      }
    }

    const payload = await getCustomerWithHistory(username);
    return res.json(payload);
  } catch (err) {
    return res.status(500).json({ error: err.message || "حدث خطأ أثناء تسجيل الدخول" });
  }
});

app.get("/api/wallet/:username", async (req, res) => {
  try {
    const username = String(req.params.username || "").trim();
    if (!username) {
      return res.status(400).json({ error: "اسم المستخدم مطلوب" });
    }
    const payload = await getCustomerWithHistory(username);
    return res.json(payload);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.get("/api/services", async (req, res) => {
  try {
    const rawServices = await callProviderApi({ action: "services" });
    const list = Array.isArray(rawServices) ? rawServices : [];

    const services = list.map((s) => {
      const baseRate = Number(s.rate) || 0;
      const sellRate = Number((baseRate * PROFIT_MARGIN).toFixed(6));
      return {
        id: Number(s.service),
        name: s.name,
        category: s.category,
        sellRate,
        min: Number(s.min) || 1,
        max: Number(s.max) || 1000000,
        refill: Boolean(s.refill),
        cancel: Boolean(s.cancel)
      };
    });

    return res.json({ services });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/topup", async (req, res) => {
  try {
    const username = String(req.body?.username || "").trim();
    const amount = Number(req.body?.amount);
    const method = String(req.body?.method || "manual").trim();
    const reference_note = String(req.body?.reference_note || "").trim();

    if (!username || !Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: "بيانات طلب الشحن غير مكتملة أو المبلغ غير صحيح" });
    }

    const { data, error } = await supabase
      .from("topups")
      .insert([{
        username,
        amount,
        method,
        reference_note,
        status: "pending"
      }])
      .select()
      .single();

    if (error) {
      return res.status(500).json({ error: error.message });
    }

    return res.json({ topup: data });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/admin/topup/approve", async (req, res) => {
  try {
    const headerSecret = req.headers["x-admin-secret"];
    const bodySecret = req.body?.adminSecret;
    const providedSecret = String(headerSecret || bodySecret || "").trim();
    const topupId = String(req.body?.topupId || "").trim();

    if (!ADMIN_SECRET || providedSecret !== ADMIN_SECRET) {
      return res.status(401).json({ error: "رمز الأدمن غير صحيح" });
    }
    if (!topupId) {
      return res.status(400).json({ error: "معرّف طلب الشحن مطلوب" });
    }

    const { data: topup, error: topErr } = await supabase
      .from("topups")
      .select("*")
      .eq("id", topupId)
      .single();

    if (topErr || !topup) {
      return res.status(404).json({ error: "طلب الشحن غير موجود" });
    }
    if (topup.status === "approved") {
      return res.status(400).json({ error: "تم اعتماد طلب الشحن مسبقاً" });
    }

    const { data: customer, error: custErr } = await supabase
      .from("customers")
      .select("id, username, balance")
      .eq("username", topup.username)
      .single();

    if (custErr || !customer) {
      return res.status(404).json({ error: "حساب العميل غير موجود" });
    }

    const newBalance = Number((Number(customer.balance || 0) + Number(topup.amount || 0)).toFixed(6));

    const { error: updCustErr } = await supabase
      .from("customers")
      .update({ balance: newBalance })
      .eq("id", customer.id);

    if (updCustErr) {
      return res.status(500).json({ error: updCustErr.message });
    }

    const { error: updTopErr } = await supabase
      .from("topups")
      .update({ status: "approved" })
      .eq("id", topup.id);

    if (updTopErr) {
      return res.status(500).json({ error: updTopErr.message });
    }

    return res.json({ ok: true, newBalance });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.post("/api/order", async (req, res) => {
  try {
    const username = String(req.body?.username || "").trim();
    const serviceId = Number(req.body?.service);
    const link = String(req.body?.link || "").trim();
    const quantity = Number(req.body?.quantity);

    if (!username || !serviceId || !link || !Number.isInteger(quantity) || quantity <= 0) {
      return res.status(400).json({ error: "يرجى إدخال الخدمة والرابط والكمية بشكل صحيح" });
    }

    const { data: customer, error: custErr } = await supabase
      .from("customers")
      .select("id, username, balance")
      .eq("username", username)
      .single();

    if (custErr || !customer) {
      return res.status(404).json({ error: "الحساب غير موجود" });
    }

    const rawServices = await callProviderApi({ action: "services" });
    const srv = (Array.isArray(rawServices) ? rawServices : []).find(
      (s) => Number(s.service) === serviceId
    );

    if (!srv) {
      return res.status(404).json({ error: "الخدمة غير متوفرة حالياً" });
    }

    const minQty = Number(srv.min) || 1;
    const maxQty = Number(srv.max) || 1000000;
    if (quantity < minQty || quantity > maxQty) {
      return res.status(400).json({ error: `الكمية يجب أن تكون بين ${minQty} و ${maxQty}` });
    }

    const sellRate = Number(srv.rate) * PROFIT_MARGIN;
    const finalCost = Number(((sellRate * quantity) / 1000).toFixed(6));
    const currentBalance = Number(customer.balance || 0);

    if (currentBalance < finalCost) {
      return res.status(400).json({ error: "الرصيد غير كافٍ لتنفيذ الطلب" });
    }

    const updatedBalance = Number((currentBalance - finalCost).toFixed(6));
    const { error: deductErr } = await supabase
      .from("customers")
      .update({ balance: updatedBalance })
      .eq("id", customer.id);

    if (deductErr) {
      return res.status(500).json({ error: deductErr.message });
    }

    let providerRes;
    try {
      providerRes = await callProviderApi({
        action: "add",
        service: String(serviceId),
        link,
        quantity: String(quantity)
      });
    } catch (provErr) {
      // إرجاع الرصيد للعميل إذا فشل إرسال الطلب للمزوّد
      await supabase
        .from("customers")
        .update({ balance: currentBalance })
        .eq("id", customer.id);

      return res.status(502).json({ error: provErr.message || "فشل تنفيذ الطلب لدى المزوّد" });
    }

    const providerOrderId = providerRes?.order ? String(providerRes.order) : "";

    const { error: ordInsErr } = await supabase.from("orders").insert([{
      username,
      service_id: serviceId,
      service_name: srv.name,
      link,
      quantity,
      final_cost: finalCost,
      provider_order_id: providerOrderId,
      status: "submitted"
    }]);

    if (ordInsErr) {
      return res.status(500).json({ error: ordInsErr.message });
    }

    return res.json({
      ok: true,
      orderId: providerOrderId,
      balance: updatedBalance
    });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.get("/api/status/:orderId", async (req, res) => {
  try {
    const orderId = String(req.params.orderId || "").trim();
    if (!orderId) {
      return res.status(400).json({ error: "رقم الطلب مطلوب" });
    }

    const data = await callProviderApi({
      action: "status",
      order: orderId
    });

    return res.json(data);
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Rashq server running on port ${PORT}`);
});

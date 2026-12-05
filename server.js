const express = require("express");
const cors = require("cors");

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const PROFIT_MARGIN = 0.05; // هامش الربح المعتمد 5%

// ضع بيانات المزوّد في متغيرات البيئة عند الاستضافة
const SMM_API_URL = process.env.SMM_API_URL || "https://justanotherpanel.com/api/v2";
const SMM_API_KEY = process.env.SMM_API_KEY || "";

async function callSmmApi(params) {
  if (!SMM_API_KEY) {
    throw new Error("SMM_API_KEY غير مضبوط في متغيرات البيئة");
  }
  const body = new URLSearchParams({ key: SMM_API_KEY, ...params });
  const res = await fetch(SMM_API_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body
  });
  return res.json();
}

// جلب الخدمات مع إضافة هامش ربح 5% تلقائياً
app.get("/api/services", async (req, res) => {
  try {
    const data = await callSmmApi({ action: "services" });
    if (!Array.isArray(data)) {
      return res.status(400).json({ error: "تعذر جلب الخدمات من المزوّد", raw: data });
    }
    const services = data.map((s) => {
      const providerRate = Number(s.rate || 0);
      const sellRate = Number((providerRate * (1 + PROFIT_MARGIN)).toFixed(4));
      return {
        id: Number(s.service),
        name: s.name,
        category: s.category,
        type: s.type,
        providerRate,
        sellRate,
        min: Number(s.min || 10),
        max: Number(s.max || 100000),
        refill: Boolean(s.refill)
      };
    });
    res.json({ margin: PROFIT_MARGIN, services });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// إرسال طلب جديد إلى مزوّد SMM
app.post("/api/order", async (req, res) => {
  try {
    const { service, link, quantity } = req.body;
    if (!service || !link || !quantity) {
      return res.status(400).json({ error: "يرجى إرسال service و link و quantity" });
    }
    const result = await callSmmApi({
      action: "add",
      service: String(service),
      link: String(link),
      quantity: String(quantity)
    });
    if (result.error) {
      return res.status(400).json({ error: result.error });
    }
    res.json({ orderId: result.order, raw: result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// متابعة حالة طلب
app.get("/api/status/:orderId", async (req, res) => {
  try {
    const result = await callSmmApi({
      action: "status",
      order: req.params.orderId
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`Rashq SMM bridge running on port ${PORT}`);
});

const express = require("express");
const cors = require("cors");

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const SMM_API_URL = process.env.SMM_API_URL || "https://justanotherpanel.com/api/v2";
const SMM_API_KEY = process.env.SMM_API_KEY || "";
const PROFIT_MARGIN = 0.05; // هامش الربح الثابت: 5%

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

app.get("/", (req, res) => {
  res.json({
    ok: true,
    platform: "Rashq SMM Backend",
    provider: "JustAnotherPanel (JAP)",
    profitMargin: `${PROFIT_MARGIN * 100}%`
  });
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
  try {
    const { service, link, quantity } = req.body;
    if (!service || !link || !quantity) {
      return res.status(400).json({ error: "يرجى إرسال service وlink وquantity" });
    }

    const data = await callJapApi({
      action: "add",
      service: String(service),
      link: String(link),
      quantity: String(quantity)
    });

    if (data.error) {
      return res.status(400).json({ error: data.error });
    }

    res.json({
      orderId: data.order,
      providerResponse: data
    });
  } catch (err) {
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

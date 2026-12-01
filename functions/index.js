const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { setGlobalOptions } = require("firebase-functions/v2");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");
const Stripe = require("stripe");

const STRIPE_SECRET_KEY = defineSecret("STRIPE_SECRET_KEY");
const STRIPE_WEBHOOK_SECRET = defineSecret("STRIPE_WEBHOOK_SECRET");

admin.initializeApp();

setGlobalOptions({
  region: "europe-west9",
});

const db = admin.firestore();

const APP_URL = "https://flow.axe-dossier.fr";

const OFFERS = {
  one_shot_49: {
    mode: "payment",
    amount: 49,
    plan: "one_shot_49",
    grantedCaseCount: 3,
    name: "Axe Flow - 3 dossiers ponctuels",
    unitAmount: 4900,
  },

  monthly_89: {
    mode: "subscription",
    amount: 89,
    plan: "monthly_89",
    grantedCaseCount: 10,
    name: "Axe Flow - Offre Pro",
    unitAmount: 8900,
  },

  monthly_169: {
    mode: "subscription",
    amount: 169,
    plan: "monthly_169",
    grantedCaseCount: 30,
    name: "Axe Flow - Offre Pro 30",
    unitAmount: 16900,
    priceId: "price_1UHgzYA5cbXOxF1tcN76SDnm",
  },
};

function normalizeOfferType(value) {
  const v = String(value || "").trim();

  if (["monthly_89", "subscription_89", "pro_89", "abonnement_89", "89"].includes(v)) {
    return "monthly_89";
  }

  if (["monthly_169", "subscription_169", "pro_30", "pro30", "abonnement_169", "169"].includes(v)) {
    return "monthly_169";
  }

  if (["one_shot_49", "dossier_49", "49"].includes(v)) {
    return "one_shot_49";
  }

  return "";
}

function inferOfferFromSession(session) {
  const metadataOffer = normalizeOfferType(session.metadata?.offerType);
  if (metadataOffer) return metadataOffer;

  const amountTotal = Number(session.amount_total || 0);
  const mode = String(session.mode || "");

  if (mode === "subscription" && amountTotal === 16900) return "monthly_169";
  if (mode === "subscription" || amountTotal === 8900) return "monthly_89";
  if (amountTotal === 4900) return "one_shot_49";

  return "";
}

function getUidFromSession(session) {
  return (
    String(session.metadata?.uid || "").trim() ||
    String(session.client_reference_id || "").trim()
  );
}

function getEmailFromSession(session) {
  return (
    String(session.metadata?.email || "").trim() ||
    String(session.customer_details?.email || "").trim() ||
    String(session.customer_email || "").trim()
  );
}

async function alreadyProcessed(userRef, stripeSessionId) {
  if (!stripeSessionId) return false;

  const existingPaymentSnap = await userRef
    .collection("payments")
    .where("stripeSessionId", "==", stripeSessionId)
    .limit(1)
    .get();

  return !existingPaymentSnap.empty;
}

async function createEntitlementFromCheckoutSession(session) {
  const uid = getUidFromSession(session);
  const email = getEmailFromSession(session);
  const offerType = inferOfferFromSession(session);

  if (!uid || !offerType) {
    console.error("Webhook impossible à rattacher :", {
      uid,
      offerType,
      client_reference_id: session.client_reference_id || "",
      metadata: session.metadata || {},
      amount_total: session.amount_total || "",
      mode: session.mode || "",
      sessionId: session.id,
    });
    throw new Error("UID ou offre manquant");
  }

  const offer = OFFERS[offerType];

  if (!offer) {
    console.error("Offre inconnue webhook:", offerType);
    throw new Error("Offre inconnue");
  }

  const userRef = db.collection("users").doc(uid);
  const now = admin.firestore.Timestamp.now();

  if (await alreadyProcessed(userRef, session.id)) {
    console.log("Paiement déjà traité:", session.id);
    return { status: "already_processed", uid, offerType };
  }

  const paymentRef = userRef.collection("payments").doc(`stripe_${session.id}`);
  const entitlementRef = userRef.collection("entitlements").doc(`stripe_${session.id}`);

  await db.runTransaction(async (tx) => {
    const paymentDoc = await tx.get(paymentRef);

    if (paymentDoc.exists) {
      return;
    }

    tx.set(paymentRef, {
      type: offerType,
      status: "paid",
      provider: "stripe",
      amount: offer.amount,
      currency: "eur",
      stripeSessionId: session.id,
      stripePaymentIntentId: session.payment_intent || "",
      stripeSubscriptionId: session.subscription || "",
      stripeCustomerId: session.customer || "",
      paymentLinkId: session.payment_link || "",
      createdAt: now,
      updatedAt: now,
    });

    tx.set(entitlementRef, {
      type: offerType,
      status: "active",
      grantedCaseCount: offer.grantedCaseCount,
      usedCaseCount: 0,
      validFrom: now,
      validUntil: null,
      source: "stripe_webhook",
      sourcePaymentId: session.id,
      stripeSessionId: session.id,
      stripeSubscriptionId: session.subscription || "",
      stripeCustomerId: session.customer || "",
      createdAt: now,
      updatedAt: now,
    });

    const userUpdate = {
      uid,
      email: email || "",
      role: "client",
      entitlementStatus: "active",
      paymentStatus: "paid",
      accountStatus: "active",
      updatedAt: now,
    };

    if (offerType === "monthly_89" || offerType === "monthly_169") {
      userUpdate.plan = offer.plan;
      userUpdate.planType = offer.plan;
      userUpdate.entitlement = offerType;
      userUpdate.subscriptionStatus = "active";
      userUpdate.monthlyQuota = offer.grantedCaseCount;
      userUpdate.monthlyUsed = 0;
    }

    if (offerType === "one_shot_49") {
      userUpdate.plan = offer.plan;
      userUpdate.planType = offer.plan;
      userUpdate.entitlement = offerType;
      userUpdate.subscriptionStatus = "none";
    }


    tx.set(userRef, userUpdate, { merge: true });
  });

  console.log("Paiement traité avec succès:", {
    uid,
    email,
    offerType,
    sessionId: session.id,
  });

  return { status: "created", uid, offerType };
}

exports.createCheckoutSession = onRequest(
  {
    cors: true,
    secrets: [STRIPE_SECRET_KEY],
  },
  async (req, res) => {
    try {
      if (req.method !== "POST") {
        return res.status(405).json({
          error: "Méthode non autorisée",
        });
      }

      const stripeSecret = STRIPE_SECRET_KEY.value();

      if (!stripeSecret) {
        console.error("STRIPE_SECRET_KEY manquant");
        return res.status(500).json({
          error: "Configuration Stripe manquante",
        });
      }

      const stripe = Stripe(stripeSecret);

      const { uid, email, offerType } = req.body || {};
      const normalizedOfferType = normalizeOfferType(offerType);

      console.log("createCheckoutSession payload:", {
        uid,
        email,
        offerType: normalizedOfferType,
      });

      if (!uid || !email || !normalizedOfferType) {
        return res.status(400).json({
          error: "uid, email ou offerType manquant",
        });
      }

      const offer = OFFERS[normalizedOfferType];

      if (!offer) {
        return res.status(400).json({
          error: "Offre inconnue",
        });
      }

      const lineItem = offer.priceId
        ? { price: offer.priceId, quantity: 1 }
        : {
            price_data: {
              currency: "eur",
              product_data: {
                name: offer.name,
              },
              unit_amount: offer.unitAmount,
            },
            quantity: 1,
          };

      if (offer.mode === "subscription" && !offer.priceId) {
        lineItem.price_data.recurring = {
          interval: "month",
        };
      }

      const sessionPayload = {
        mode: offer.mode,
        customer_email: email,
        client_reference_id: uid,
        line_items: [lineItem],
        success_url: `${APP_URL}/merci.html?offer=${normalizedOfferType}&session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${APP_URL}/index.html?payment=cancelled`,
        metadata: {
          uid,
          email,
          offerType: normalizedOfferType,
        },
      };

      if (offer.mode === "subscription") {
        sessionPayload.subscription_data = {
          metadata: {
            uid,
            email,
            offerType: normalizedOfferType,
          },
        };
      }

      const session = await stripe.checkout.sessions.create(sessionPayload);

      console.log("Stripe session créée:", session.id);

      return res.status(200).json({
        url: session.url,
      });
    } catch (error) {
      console.error("createCheckoutSession ERROR:", {
        message: error.message,
        type: error.type,
        code: error.code,
        stack: error.stack,
      });

      return res.status(500).json({
        error: error.message || "Erreur session Stripe",
      });
    }
  }
);


// ===== Portail client Stripe : gérer / résilier un abonnement =====
exports.createCustomerPortalSession = onRequest(
  {
    cors: true,
    secrets: [STRIPE_SECRET_KEY],
  },
  async (req, res) => {
    try {
      if (req.method !== "POST") {
        return res.status(405).json({ error: "Méthode non autorisée" });
      }

      const authHeader = String(req.headers.authorization || "");
      if (!authHeader.startsWith("Bearer ")) {
        return res.status(401).json({ error: "Connexion requise" });
      }

      const decoded = await admin.auth().verifyIdToken(authHeader.slice(7));
      const uid = decoded.uid;
      const userRef = db.collection("users").doc(uid);

      // Ne jamais accepter un customer Stripe envoyé par le navigateur.
      // On le récupère uniquement depuis les paiements/entitlements du compte authentifié.
      const paymentsSnap = await userRef.collection("payments")
        .where("stripeCustomerId", "!=", "")
        .limit(20)
        .get();

      let stripeCustomerId = "";
      paymentsSnap.forEach((docSnap) => {
        const data = docSnap.data() || {};
        if (!stripeCustomerId && data.stripeCustomerId) {
          stripeCustomerId = String(data.stripeCustomerId).trim();
        }
      });

      if (!stripeCustomerId) {
        const entSnap = await userRef.collection("entitlements")
          .where("stripeCustomerId", "!=", "")
          .limit(20)
          .get();

        entSnap.forEach((docSnap) => {
          const data = docSnap.data() || {};
          if (!stripeCustomerId && data.stripeCustomerId) {
            stripeCustomerId = String(data.stripeCustomerId).trim();
          }
        });
      }

      if (!stripeCustomerId) {
        return res.status(404).json({
          error: "Aucun abonnement Stripe n’est associé à ce compte.",
        });
      }

      const stripeSecret = STRIPE_SECRET_KEY.value();
      if (!stripeSecret) {
        return res.status(500).json({ error: "Configuration Stripe manquante" });
      }

      const stripe = Stripe(stripeSecret);
      const session = await stripe.billingPortal.sessions.create({
        customer: stripeCustomerId,
        return_url: `${APP_URL}/support.html`,
      });

      return res.status(200).json({ url: session.url });
    } catch (error) {
      console.error("createCustomerPortalSession ERROR:", error);
      return res.status(500).json({
        error: "Impossible d’ouvrir le portail d’abonnement.",
      });
    }
  }
);

exports.stripeWebhook = onRequest(
  {
    cors: false,
    secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET],
  },
  async (req, res) => {
    try {
      const stripeSecret = STRIPE_SECRET_KEY.value();
      const webhookSecret = STRIPE_WEBHOOK_SECRET.value();

      if (!stripeSecret || !webhookSecret) {
        console.error("Secret Stripe ou Webhook manquant");
        return res.status(500).send("Configuration Stripe manquante");
      }

      const stripe = Stripe(stripeSecret);
      const sig = req.headers["stripe-signature"];

      let event;

      try {
        event = stripe.webhooks.constructEvent(
          req.rawBody,
          sig,
          webhookSecret
        );
      } catch (error) {
        console.error("Webhook signature invalide:", error.message);
        return res.status(400).send(`Webhook Error: ${error.message}`);
      }

      console.log("Webhook reçu:", event.type);

      if (event.type === "checkout.session.completed") {
        const session = event.data.object;
        await createEntitlementFromCheckoutSession(session);
        return res.status(200).send("ok");
      }

      if (event.type === "invoice.paid") {
        console.log("invoice.paid reçu mais non traité pour le moment");
        return res.status(200).send("invoice.paid ignoré");
      }

      if (event.type === "customer.subscription.deleted") {
        const subscription = event.data.object;
        const uid = String(subscription.metadata?.uid || "").trim();
        if (uid) {
          const userRef = db.collection("users").doc(uid);
          const entSnap = await userRef.collection("entitlements")
            .where("stripeSubscriptionId", "==", subscription.id).get();
          const batch = db.batch();
          batch.set(userRef, {
            subscriptionStatus: "inactive",
            entitlementStatus: "inactive",
            updatedAt: admin.firestore.Timestamp.now()
          }, { merge: true });
          entSnap.forEach((docSnap) => batch.update(docSnap.ref, {
            status: "inactive",
            updatedAt: admin.firestore.Timestamp.now()
          }));
          await batch.commit();
        }
        return res.status(200).send("subscription.deleted traité");
      }

      return res.status(200).send("Event ignoré");
    } catch (error) {
      console.error("stripeWebhook ERROR:", {
        message: error.message,
        type: error.type,
        code: error.code,
        stack: error.stack,
      });

      return res.status(500).send("Webhook error");
    }
  }
);


// ===== Prospection Axe Flow : suivi anonyme par campagne =====
const MARKETING_EVENT_TYPES = new Set(["DEMO_VIEW","TARIFF_CLICK","SIGNUP_CLICK"]);
function cleanMarketingValue(value,maxLen){return String(value||"").trim().toLowerCase().replace(/[^a-z0-9àâäéèêëîïôöùûüç._-]/gi,"-").replace(/-+/g,"-").slice(0,maxLen);}

// Suivi Axe Flow : identifiant navigateur uniquement après consentement.
const FLOW_DEVICE_COLLECTION = "marketingAdminDevices";
async function verifyFlowAdmin(req) {
  const h = String(req.headers.authorization || "");
  if (!h.startsWith("Bearer ")) return null;
  const decoded = await admin.auth().verifyIdToken(h.slice(7));
  const snap = await db.collection("users").doc(decoded.uid).get();
  const u = snap.exists ? snap.data() : {};
  return (u.role === "admin" || u.isAdmin === true || u.plan === "superadmin" || u.planType === "superadmin" || decoded.admin === true) ? decoded : null;
}
exports.registerFlowAdminDevice = onRequest({cors:true}, async(req,res)=>{
  try {
    if(req.method !== "POST") return res.status(405).json({error:"Méthode non autorisée"});
    const user = await verifyFlowAdmin(req);
    if(!user) return res.status(403).json({error:"Accès administrateur requis"});
    const visitorId = cleanMarketingValue(req.body?.visitorId,100);
    const label = String(req.body?.label||"Mon appareil").trim().slice(0,60);
    if(!/^[a-z0-9_-]{16,100}$/.test(visitorId)) return res.status(400).json({error:"Identifiant appareil invalide"});
    await db.collection(FLOW_DEVICE_COLLECTION).doc(visitorId).set({label,registeredBy:user.uid,updatedAt:admin.firestore.Timestamp.now()},{merge:true});
    return res.json({ok:true,label});
  } catch(e){console.error("registerFlowAdminDevice",e);return res.status(500).json({error:"Enregistrement impossible"});}
});

exports.trackMarketingEvent=onRequest({cors:true},async(req,res)=>{
  try{
    if(req.method!=="POST")return res.status(405).json({error:"Méthode non autorisée"});
    let payload=req.body||{};
    if(Buffer.isBuffer(payload)){
      try{payload=JSON.parse(payload.toString("utf8"));}catch(_){payload={};}
    }else if(typeof payload==="string"){
      try{payload=JSON.parse(payload);}catch(_){payload={};}
    }
    const type=String(payload?.type||"").toUpperCase();
    if(!MARKETING_EVENT_TYPES.has(type))return res.status(400).json({error:"Événement invalide"});
    const source=cleanMarketingValue(payload?.source||"direct",60)||"direct";
    const campaign=cleanMarketingValue(payload?.campaign||"sans-campagne",80)||"sans-campagne";
    const sessionId=cleanMarketingValue(payload?.sessionId,100);
    const visitorId=cleanMarketingValue(payload?.visitorId,100);
    if(!sessionId)return res.status(400).json({error:"Session manquante"});
    const docId=Buffer.from(`${campaign}__${source}__${sessionId}__${type}`).toString("base64url").slice(0,900);
    const ref=db.collection("marketingEvents").doc(docId);
    const existing=await ref.get();
    if(existing.exists){if(visitorId && !existing.data()?.visitorId) await ref.update({visitorId});}
    else await ref.set({type,source,campaign,sessionId,visitorId: /^[a-z0-9_-]{16,100}$/.test(visitorId)?visitorId:null,dayKey:new Date().toISOString().slice(0,10),createdAt:admin.firestore.Timestamp.now()});
    return res.status(200).json({ok:true});
  }catch(error){console.error("trackMarketingEvent ERROR",error);return res.status(500).json({error:"Erreur de suivi"});}
});

exports.marketingStats=onRequest({cors:true},async(req,res)=>{
  try{
    if(req.method!=="GET")return res.status(405).json({error:"Méthode non autorisée"});
    const verified = await verifyFlowAdmin(req);
    if(!verified)return res.status(403).json({error:"Accès administrateur requis"});
    const devicesSnap = await db.collection(FLOW_DEVICE_COLLECTION).get();
    const adminIds = new Set(devicesSnap.docs.map(d=>d.id));
    const snap=await db.collection("marketingEvents").orderBy("createdAt","desc").limit(5000).get(),groups={};
    snap.forEach(d=>{const e=d.data(),k=`${e.source||"direct"}||${e.campaign||"sans-campagne"}`;if(!groups[k])groups[k]={source:e.source||"direct",campaign:e.campaign||"sans-campagne",demoViews:0,tariffClicks:0,signupClicks:0,adminViews:0,externalViews:0,uniqueIds:new Set(),lastActivity:0};if(e.type==="DEMO_VIEW"){groups[k].demoViews++;if(e.visitorId){groups[k].uniqueIds.add(e.visitorId);if(adminIds.has(e.visitorId))groups[k].adminViews++;else groups[k].externalViews++;}}if(e.type==="TARIFF_CLICK")groups[k].tariffClicks++;if(e.type==="SIGNUP_CLICK")groups[k].signupClicks++;const ms=e.createdAt?.toMillis?e.createdAt.toMillis():0;if(ms>groups[k].lastActivity)groups[k].lastActivity=ms;});
    return res.status(200).json({ok:true,rows:Object.values(groups).map(g=>({...g,uniqueVisitors:g.uniqueIds.size,uniqueVisitorIds:[...g.uniqueIds],uniqueIds:undefined})).sort((a,b)=>b.lastActivity-a.lastActivity),totalEvents:snap.size});
  }catch(error){console.error("marketingStats ERROR",error);return res.status(500).json({error:"Impossible de charger les statistiques"});}
});



// ===== Axe Flow : alertes d'échéances internes à « Mon entreprise » =====
// Une alerte J-1 et une alerte J0, à 08:00 Europe/Paris.
// Aucun message n'est adressé au débiteur.
const BREVO_API_KEY = defineSecret("BREVO_API_KEY");
const ALERT_STAGES = {
  RELANCE_1: "Première relance à préparer",
  RELANCE_2: "Deuxième relance à préparer",
  RELANCE_3: "Troisième relance à préparer",
  MED: "Mise en demeure à préparer",
  INJONCTION: "Injonction de payer à préparer",
};
const ALERT_SENDER = { name: "Axe Flow", email: "contact@axe-dossier.fr" };

function parisDay(offset = 0) {
  const now = new Date(Date.now() + offset * 86400000);
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
}
function dateOnly(value) {
  if (!value) return "";
  if (typeof value === "string") return /^\d{4}-\d{2}-\d{2}$/.test(value.slice(0, 10)) ? value.slice(0, 10) : "";
  const date = typeof value.toDate === "function" ? value.toDate() : value instanceof Date ? value : null;
  return date && !Number.isNaN(date.getTime())
    ? new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit", day: "2-digit" }).format(date)
    : "";
}
function plusCalendarDays(iso, n) {
  const d = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return "";
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function dueForCase(d, profile) {
  if (d.nextActionAt) return dateOnly(d.nextActionAt);
  if (d.nextAction !== "RELANCE_1") return "";
  const invoices = Array.isArray(d.invoices) ? d.invoices : [];
  const dueDates = invoices.map(x => dateOnly(x.dueDate)).filter(Boolean).sort();
  const due = dueDates[0] || dateOnly(d.dueDate);
  if (!due) return "";
  const delay = Number(profile?.recoveryDelays?.r1AfterDue ?? 3);
  return plusCalendarDays(due, Number.isFinite(delay) ? Math.max(0, Math.min(365, delay)) : 3);
}
function safeText(value) {
  return String(value || "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
}
async function sendBrevoAlert({to, subject, html}) {
  const response = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": BREVO_API_KEY.value(), "Content-Type": "application/json", accept: "application/json" },
    body: JSON.stringify({ sender: ALERT_SENDER, to: [{ email: to }], subject, htmlContent: html }),
  });
  if (!response.ok) throw new Error(`Brevo HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
}
// Le suivi V2 conserve les données dans les événements court_followup.
function courtDeadline(events) {
  const latest = events.filter(e => e.action === "court_followup")
    .sort((a,b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0))[0];
  if (!latest) return null;
  const lines = String(latest.description || "").split("\n");
  const field = prefix => (lines.find(line => line.startsWith(prefix)) || "").slice(prefix.length).trim();
  const status = field("Statut : ");
  const terminal = ["Ordonnance reçue", "Requête rejetée"].includes(status);
  return { rg: field("RG : "), status, due: terminal ? "" : dateOnly(field("Prochaine relance : ")) };
}

exports.sendCompanyDeadlineAlerts = onSchedule({
  schedule: "0 8 * * *",
  timeZone: "Europe/Paris",
  secrets: [BREVO_API_KEY],
  timeoutSeconds: 540,
  memory: "256MiB",
}, async () => {
  const today = parisDay();
  const tomorrow = plusCalendarDays(today, 1);
  let checked = 0, sent = 0, failed = 0;
  // Parcours des dossiers sans index composite supplémentaire.
  let cursor = null;
  while (true) {
    let query = db.collectionGroup("requests").orderBy(admin.firestore.FieldPath.documentId()).limit(250);
    if (cursor) query = query.startAfter(cursor);
    const page = await query.get();
    if (page.empty) break;
    const userCache = new Map();
    for (const docSnap of page.docs) {
      const d = docSnap.data() || {};
      checked++;
      if (d.lifecycleStatus === "closed" || d.lifecycleStatus === "closing" || d.status === "paid_closed" || d.status === "paid_pending_closure" || Number(d.principalBalance ?? d.amountTTC ?? 0) <= 0) continue;
      const userRef = docSnap.ref.parent.parent;
      if (!userRef || userRef.parent.id !== "users") continue;
      let user = userCache.get(userRef.id);
      if (!user) {
        const snap = await userRef.get();
        user = snap.exists ? snap.data() || {} : {};
        userCache.set(userRef.id, user);
      }
      const email = String(user.businessProfile?.email || "").trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) continue;
      let follow;
      try {
        const events = await docSnap.ref.collection("events").where("action", "==", "court_followup").get();
        follow = courtDeadline(events.docs.map(e => e.data()));
      } catch (err) {
        failed++;
        console.error("Lecture du suivi judiciaire impossible", docSnap.ref.path, err);
        continue;
      }
      // Un suivi judiciaire remplace les rappels de préparation de la requête.
      if (!follow && !ALERT_STAGES[d.nextAction]) continue;
      const alertStage = follow ? "COURT_FOLLOWUP" : d.nextAction;
      const due = follow ? follow.due : dueForCase(d, user.businessProfile);
      const timing = due === today ? "jour-j" : due === tomorrow ? "veille" : "";
      if (!timing) continue;
      const alertId = `deadline_${alertStage}_${due}_${timing}`;
      const alertRef = docSnap.ref.collection("emailAlerts").doc(alertId);
      try {
        // Création atomique : empêche deux exécutions concurrentes de renvoyer le même mail.
        await alertRef.create({ status: "sending", recipient: email, stage: alertStage, dueDate: due, createdAt: admin.firestore.FieldValue.serverTimestamp() });
      } catch (err) {
        if (err.code === 6 || err.code === "already-exists") continue;
        console.error("Alerte verrouillage impossible", docSnap.ref.path, err);
        failed++;
        continue;
      }
      const name = String(d.debtorName || d.debiteurName || "Dossier");
      const stage = follow ? "Relancer le greffe" : ALERT_STAGES[d.nextAction];
      const court = d.injunctionCourt || {};
      const courtDetails = follow ? `<p>Numéro RG : ${safeText(follow.rg || "Non renseigné")}<br>Statut : ${safeText(follow.status)}<br>Juridiction : ${safeText(court.name || d.courtName || "Non renseignée")}<br>Adresse : ${safeText([court.address || d.courtAddress, court.zip || d.courtZip, court.city || d.courtCity].filter(Boolean).join(" "))}</p>` : "";
      const subject = `Axe Flow — ${timing === "veille" ? "Demain" : "Aujourd'hui"} : ${stage}`;
      const html = `<p>Bonjour,</p><p>Rappel Axe Flow : <strong>${safeText(stage)}</strong> ${timing === "veille" ? "demain" : "aujourd'hui"} (${safeText(due.split("-").reverse().join("/"))}).</p><p>Dossier : <strong>${safeText(name)}</strong><br>Référence : ${safeText(d.reference || d.ref || docSnap.id)}</p>${courtDetails}<p>Consultez votre <a href="https://flow.axe-dossier.fr/tableau-de-bord.html">tableau de bord Axe Flow</a> pour préparer l'action.</p><p>Cette notification est réservée à votre entreprise. Aucun e-mail n'a été envoyé au débiteur.</p>`;
      try {
        await sendBrevoAlert({ to: email, subject, html });
        await alertRef.update({ status: "sent", sentAt: admin.firestore.FieldValue.serverTimestamp() });
        sent++;
      } catch (err) {
        failed++;
        console.error("Alerte Brevo échouée", docSnap.ref.path, err);
        // Laisser une trace d'échec ; pas de réenvoi automatique sans vérification.
        await alertRef.update({ status: "failed", error: String(err.message || err).slice(0, 300) });
      }
    }
    cursor = page.docs[page.docs.length - 1];
    if (page.size < 250) break;
  }
  console.log("Alertes Axe Flow", { today, checked, sent, failed });
});

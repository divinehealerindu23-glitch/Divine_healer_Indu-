import crypto from "node:crypto";

const FIREBASE_API_KEY = process.env.FIREBASE_API_KEY || "AIzaSyBsGiw7l7gx26Ja_oBFqNj9OAorUNYSOus";
const TEST_BOOKING_EMAILS = new Set(["divinehealerindu23@gmail.com", "dshikha255@gmail.com"]);

async function verifyTestBookingUser(req) {
  const authorization = req.headers.authorization || "";
  const match = authorization.match(/^Bearer\s+(.+)$/i);
  if (!match) return false;
  try {
    const response = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + FIREBASE_API_KEY, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ idToken: match[1] })
    });
    if (!response.ok) return false;
    const account = (await response.json()).users?.[0];
    return !!account && account.emailVerified === true && account.disabled !== true && TEST_BOOKING_EMAILS.has((account.email || "").toLowerCase());
  } catch { return false; }
}

const APPS_SCRIPT_URL = "https://script.google.com/macros/s/AKfycbxWAqAuaNTRprOZWRtLRNYMnNtFCN_mEF5ZTGCKTfUTluzMF-7Pb3YvWEA8mHxObG1HAg/exec";
const AMOUNT_PAISE = 30000;

function clean(value, max = 1000) {
  return String(value || "").trim().replace(/[\u0000-\u001F\u007F]/g, "").slice(0, max);
}

function razorpayAuth() {
  const keyId = process.env.raz_Live_API_Key;
  const keySecret = process.env.raz_Live_Key_Secret;
  if (!keyId || !keySecret) throw new Error("Razorpay is not configured on the server. Please contact the website administrator.");
  return { keyId, keySecret, authorization: "Basic " + Buffer.from(keyId + ":" + keySecret).toString("base64") };
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ success: false, error: "Method not allowed." });
  }

  try {
    const { name, phone, service, readingOption = "", knot = "", message = "", razorpay_order_id, razorpay_payment_id, razorpay_signature, testMode = false } = req.body || {};
    const booking = {
      name: clean(name, 120),
      phone: clean(phone, 40),
      service: clean(service, 160),
      readingOption: clean(readingOption, 100),
      knot: clean(knot, 100),
      message: clean(message, 1000)
    };

    if (!booking.name || !booking.phone || !booking.service) {
      return res.status(400).json({ success: false, error: "Please provide your name, phone number, and service." });
    }
    if (booking.phone.replace(/\D/g, "").length < 10) {
      return res.status(400).json({ success: false, error: "Please enter a valid phone number with at least 10 digits." });
    }
    if (testMode === true) {
      const authorised = await verifyTestBookingUser(req);
      if (!authorised) return res.status(403).json({ success: false, error: "No-payment booking is available only to the two verified authorised accounts." });
      const testMessage = clean([
        booking.readingOption ? "Reading option: " + booking.readingOption : "",
        booking.knot ? "Knot: " + booking.knot : "",
        "Booking type: ADMIN TEST",
        "Payment status: NOT PAID — TEST ONLY",
        booking.message
      ].filter(Boolean).join(" | "), 1000);
      const upstream = await fetch(APPS_SCRIPT_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({ name: booking.name, phone: booking.phone, service: booking.service, message: testMessage }),
        redirect: "follow"
      });
      const raw = await upstream.text();
      let result;
      try { result = JSON.parse(raw); }
      catch {
        const contentType = upstream.headers.get("content-type") || "unknown content type";
        let finalHost = "unknown host";
        try { finalHost = new URL(upstream.url).hostname; } catch {}
        const detail = `Google Apps Script returned HTTP ${upstream.status} (${contentType}) after redirect to ${finalHost}.`;
        console.error("[booking-test] Apps Script response was not JSON:", detail, "redirected:", upstream.redirected);
        throw new Error(detail + " Check that the web app is deployed as the latest version and access is set to Anyone.");
      }
      if (!upstream.ok || !result.success) throw new Error(result.error || "The test booking could not be saved.");
      return res.status(200).json({ success: true, bookingId: result.bookingId, status: "test", paymentStatus: "NOT PAID" });
    }

    const { keySecret, authorization } = razorpayAuth();
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({ success: false, error: "Payment verification details are missing. No booking was confirmed." });
    }

    const expected = crypto.createHmac("sha256", keySecret).update(razorpay_order_id + "|" + razorpay_payment_id).digest("hex");
    const providedBuffer = Buffer.from(String(razorpay_signature));
    const expectedBuffer = Buffer.from(expected);
    if (providedBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(providedBuffer, expectedBuffer)) {
      return res.status(400).json({ success: false, error: "Payment signature could not be verified. No booking was confirmed." });
    }

    const orderResponse = await fetch("https://api.razorpay.com/v1/orders/" + encodeURIComponent(razorpay_order_id), {
      headers: { Authorization: authorization }
    });
    const order = await orderResponse.json();
    if (!orderResponse.ok || order.amount !== AMOUNT_PAISE || order.currency !== "INR" || order.notes?.service !== booking.service) {
      return res.status(400).json({ success: false, error: "The payment order does not match the selected service and ₹300 fee. No booking was confirmed." });
    }

    const paymentResponse = await fetch("https://api.razorpay.com/v1/payments/" + encodeURIComponent(razorpay_payment_id), {
      headers: { Authorization: authorization }
    });
    const payment = await paymentResponse.json();
    if (!paymentResponse.ok || payment.order_id !== razorpay_order_id || payment.amount !== AMOUNT_PAISE || payment.currency !== "INR") {
      return res.status(400).json({ success: false, error: "Payment details do not match this ₹300 booking. No booking was confirmed." });
    }

    let finalPayment = payment;
    if (payment.status === "authorized") {
      const captureResponse = await fetch("https://api.razorpay.com/v1/payments/" + encodeURIComponent(razorpay_payment_id) + "/capture", {
        method: "POST",
        headers: { Authorization: authorization, "Content-Type": "application/json" },
        body: JSON.stringify({ amount: AMOUNT_PAISE, currency: "INR" })
      });
      finalPayment = await captureResponse.json();
      if (!captureResponse.ok) {
        return res.status(502).json({ success: false, error: "Payment was authorised but capture is still pending. Please contact Indu with payment ID " + razorpay_payment_id + "." });
      }
    }
    if (finalPayment.status !== "captured") {
      return res.status(402).json({ success: false, error: "Razorpay has not confirmed a captured payment yet. Your appointment is not confirmed; please contact Indu if money was deducted." });
    }

    const sheetBooking = {
      name: booking.name,
      phone: booking.phone,
      service: booking.service,
      message: clean([
        booking.readingOption ? "Reading option: " + booking.readingOption : "",
        booking.knot ? "Knot: " + booking.knot : "",
        "Consultation and booking fee: ₹300",
        "Payment ID: " + razorpay_payment_id,
        "Payment status: captured",
        booking.message
      ].filter(Boolean).join(" | "), 1000)
    };

    const upstream = await fetch(APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(sheetBooking),
      redirect: "follow"
    });
    const raw = await upstream.text();
    let result;
    try { result = JSON.parse(raw); }
    catch { throw new Error("Payment succeeded, but the booking sheet did not return a valid response. Please contact Indu with payment ID " + razorpay_payment_id + "."); }

    if (!upstream.ok || !result.success) {
      throw new Error(result.error || "Payment succeeded, but the booking could not be saved. Please contact Indu with payment ID " + razorpay_payment_id + ".");
    }

    return res.status(200).json({
      success: true,
      bookingId: result.bookingId,
      paymentId: razorpay_payment_id,
      amountPaid: 300,
      status: "confirmed"
    });
  } catch (error) {
    return res.status(502).json({
      success: false,
      error: error instanceof Error ? error.message : "Unable to verify payment or save the booking."
    });
  }
}

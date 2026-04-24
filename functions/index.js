/**
 * SkillSwap - Cloud Functions für Skill-Transfers
 *
 * Firestore-Struktur:
 *
 *   users/{userId}
 *     - credits: number            // aktueller Zeit-Credit-Stand
 *     - displayName: string
 *
 *   skillTransfers/{transferId}
 *     - providerId: string         // Nutzer A (erbringt die Leistung, erhält Credits)
 *     - requesterId: string        // Nutzer B (beauftragt die Leistung, zahlt Credits)
 *     - credits: number            // X Zeit-Credits
 *     - skillTitle: string
 *     - status: 'pending' | 'completed' | 'cancelled'
 *     - providerConfirmed: boolean
 *     - requesterConfirmed: boolean
 *     - createdAt: Timestamp
 *     - updatedAt: Timestamp
 *     - completedAt: Timestamp | null
 */

const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { setGlobalOptions } = require("firebase-functions/v2");
const admin = require("firebase-admin");

admin.initializeApp();
setGlobalOptions({ region: "europe-west1", maxInstances: 20 });

const db = admin.firestore();
const { FieldValue } = admin.firestore;

/**
 * Legt einen neuen Skill-Transfer an (Status: pending).
 * Aufrufer ist typischerweise Nutzer B (Requester), nachdem er A beauftragt hat.
 */
exports.createSkillTransfer = onCall(async (request) => {
  const auth = request.auth;
  if (!auth) {
    throw new HttpsError("unauthenticated", "Login erforderlich.");
  }

  const { providerId, credits, skillTitle } = request.data || {};
  const requesterId = auth.uid;

  if (typeof providerId !== "string" || !providerId) {
    throw new HttpsError("invalid-argument", "providerId fehlt.");
  }
  if (providerId === requesterId) {
    throw new HttpsError("invalid-argument", "Selbst-Transfer ist nicht erlaubt.");
  }
  if (!Number.isInteger(credits) || credits <= 0) {
    throw new HttpsError("invalid-argument", "credits muss eine positive Ganzzahl sein.");
  }
  if (typeof skillTitle !== "string" || skillTitle.trim().length === 0) {
    throw new HttpsError("invalid-argument", "skillTitle fehlt.");
  }

  const transferRef = await db.collection("skillTransfers").add({
    providerId,
    requesterId,
    credits,
    skillTitle: skillTitle.trim(),
    status: "pending",
    providerConfirmed: false,
    requesterConfirmed: false,
    createdAt: FieldValue.serverTimestamp(),
    updatedAt: FieldValue.serverTimestamp(),
    completedAt: null,
  });

  return { transferId: transferRef.id };
});

/**
 * Bestätigt einen Skill-Transfer. Nutzer A und Nutzer B rufen diese Funktion
 * unabhängig voneinander auf. Erst wenn beide bestätigt haben, erfolgt der
 * atomare Credit-Transfer inklusive Guthaben-Prüfung.
 */
exports.confirmSkillTransfer = onCall(async (request) => {
  const auth = request.auth;
  if (!auth) {
    throw new HttpsError("unauthenticated", "Login erforderlich.");
  }

  const { transferId } = request.data || {};
  if (typeof transferId !== "string" || !transferId) {
    throw new HttpsError("invalid-argument", "transferId fehlt.");
  }

  const transferRef = db.collection("skillTransfers").doc(transferId);
  const uid = auth.uid;

  return db.runTransaction(async (tx) => {
    const transferSnap = await tx.get(transferRef);
    if (!transferSnap.exists) {
      throw new HttpsError("not-found", "Transfer existiert nicht.");
    }

    const transfer = transferSnap.data();

    if (transfer.status === "completed") {
      throw new HttpsError("failed-precondition", "Transfer ist bereits abgeschlossen.");
    }
    if (transfer.status === "cancelled") {
      throw new HttpsError("failed-precondition", "Transfer wurde abgebrochen.");
    }

    const isProvider = uid === transfer.providerId;
    const isRequester = uid === transfer.requesterId;
    if (!isProvider && !isRequester) {
      throw new HttpsError("permission-denied", "Nicht an diesem Transfer beteiligt.");
    }

    const providerConfirmed = transfer.providerConfirmed || isProvider;
    const requesterConfirmed = transfer.requesterConfirmed || isRequester;

    // Noch nicht beidseitig bestätigt - nur Bestätigung vermerken.
    if (!providerConfirmed || !requesterConfirmed) {
      tx.update(transferRef, {
        providerConfirmed,
        requesterConfirmed,
        updatedAt: FieldValue.serverTimestamp(),
      });
      return { status: "pending", providerConfirmed, requesterConfirmed };
    }

    // Beide bestätigt -> Credits atomar übertragen.
    const providerRef = db.collection("users").doc(transfer.providerId);
    const requesterRef = db.collection("users").doc(transfer.requesterId);

    const [providerSnap, requesterSnap] = await Promise.all([
      tx.get(providerRef),
      tx.get(requesterRef),
    ]);

    if (!providerSnap.exists || !requesterSnap.exists) {
      throw new HttpsError("not-found", "Beteiligtes Nutzerkonto fehlt.");
    }

    const requesterCredits = requesterSnap.get("credits") ?? 0;
    if (requesterCredits < transfer.credits) {
      // Transfer abbrechen, damit er nicht ewig offen bleibt.
      tx.update(transferRef, {
        status: "cancelled",
        providerConfirmed,
        requesterConfirmed,
        updatedAt: FieldValue.serverTimestamp(),
      });
      throw new HttpsError(
        "failed-precondition",
        "Nutzer B hat nicht genügend Credits."
      );
    }

    tx.update(requesterRef, { credits: FieldValue.increment(-transfer.credits) });
    tx.update(providerRef, { credits: FieldValue.increment(transfer.credits) });
    tx.update(transferRef, {
      status: "completed",
      providerConfirmed: true,
      requesterConfirmed: true,
      updatedAt: FieldValue.serverTimestamp(),
      completedAt: FieldValue.serverTimestamp(),
    });

    return { status: "completed", credits: transfer.credits };
  });
});

/**
 * Bricht einen noch nicht abgeschlossenen Transfer ab.
 * Nur Provider oder Requester dürfen abbrechen.
 */
exports.cancelSkillTransfer = onCall(async (request) => {
  const auth = request.auth;
  if (!auth) {
    throw new HttpsError("unauthenticated", "Login erforderlich.");
  }

  const { transferId } = request.data || {};
  if (typeof transferId !== "string" || !transferId) {
    throw new HttpsError("invalid-argument", "transferId fehlt.");
  }

  const transferRef = db.collection("skillTransfers").doc(transferId);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(transferRef);
    if (!snap.exists) {
      throw new HttpsError("not-found", "Transfer existiert nicht.");
    }
    const t = snap.data();
    if (auth.uid !== t.providerId && auth.uid !== t.requesterId) {
      throw new HttpsError("permission-denied", "Nicht an diesem Transfer beteiligt.");
    }
    if (t.status !== "pending") {
      throw new HttpsError("failed-precondition", `Transfer ist bereits '${t.status}'.`);
    }

    tx.update(transferRef, {
      status: "cancelled",
      updatedAt: FieldValue.serverTimestamp(),
    });
    return { status: "cancelled" };
  });
});

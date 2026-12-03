require('dotenv').config();
const { initializeApp, deleteApp, cert, applicationDefault } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { getMessaging } = require('firebase-admin/messaging');
const { runReminders } = require('./reminders');

async function main() {
  let credential;
  try { credential = process.env.FIREBASE_SERVICE_ACCOUNT ? cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) : applicationDefault(); }
  catch { throw new Error('Invalid Firebase server credentials.'); }
  const app = initializeApp({ projectId: process.env.FIREBASE_PROJECT_ID || 'guerreroba', credential });
  const db = getFirestore(app);
  try {
    const result = await runReminders(db, getMessaging(app));
    console.log(JSON.stringify(result));
    if (result.failures) process.exitCode = 1;
  } finally { await db.terminate(); await deleteApp(app); }
}
main().catch(() => { console.error('Reminder job failed. Check Firebase access and FCM configuration.'); process.exitCode = 1; });

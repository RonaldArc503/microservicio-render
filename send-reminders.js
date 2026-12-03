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
    const messaging = getMessaging(app);
    if (process.argv[2] === '--check') {
      await db.collection('cutReminders').limit(1).get();
      await messaging.send({ topic: 'guerrero-reminders-validation', data: { type: 'configuration_check' } }, true);
      console.log('Firestore and FCM validation succeeded. No reminders delivered.');
      return;
    }
    if (process.argv.length > 2) throw new Error('Invalid reminder job arguments.');
    const result = await runReminders(db, messaging);
    console.log(JSON.stringify(result));
    if (result.failures) process.exitCode = 1;
  } finally { await db.terminate(); await deleteApp(app); }
}
main().catch(() => { console.error('Reminder job failed. Check Firebase access and FCM configuration.'); process.exitCode = 1; });

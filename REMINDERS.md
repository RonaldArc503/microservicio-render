# Recordatorios de corte

El módulo `reminders.js` emite una broma en los días calendario 6, 7, 8 y 11 desde el último corte confirmado de lealtad. America/El_Salvador; el corte es día 0. Termina después del día 11 y reinicia con otro corte/canje. La pausa se conserva entre cortes. Servicios con `countsAsHaircut=false` y visitas corregidas se excluyen.

## Render Cron Job

- Build: `npm ci`
- Comando: `npm run reminders`
- Schedule: `0 16 * * *` (10:00 El Salvador; cron usa UTC).
- Variables: `FIREBASE_PROJECT_ID` y `FIREBASE_SERVICE_ACCOUNT` o `GOOGLE_APPLICATION_CREDENTIALS`. Cuenta de servicio con lectura/escritura Firestore y permiso de envío Firebase Cloud Messaging.
- FCM HTTP v1 habilitado en el mismo proyecto de la app. No se crean servicios o cargos automáticamente.

## Integración

`POST /api/reminders/preferences` exige Firebase Auth y admite `action` (`enable`, `pause`, `sync`, `detach`), `installationId` y `token` para enable/sync. Solo el cliente puede activar. El UID sale del token Firebase, nunca del body. Un sync no activa ni toma el lugar de otro dispositivo. Activar elige el teléfono y genera una revisión nueva; pausar afecta a toda la cuenta.

`POST /api/reminders/validate` exige Firebase Auth, `installationId` y `key`; devuelve `valid` y el texto si el aviso aún corresponde. Android debe usar mensajes FCM de datos y validar antes de mostrar. No usar un payload `notification` que Android muestre automáticamente y pueda saltarse la pausa.

Cada corte/día se reclama una sola vez en una transacción antes de llamar a FCM. No se reintenta ese aviso después de un resultado incierto; un fallo puede perder el aviso, pero no generar reenvíos promocionales duplicados. Los tokens inválidos se retiran. Los mensajes caducan en cuatro horas, no se acumulan avisos perdidos y se muestran solo entre las 10:00 y las 18:59 de El Salvador.

Consultar `docs/RECORDATORIOS_CORTE_2026-12-03.md` en el proyecto Android para el comportamiento completo. La activación requiere publicar backend, reglas y app; no se desplegó el cambio ni se enviaron push reales.

`npm test` incluye pruebas unitarias. Las pruebas Firestore/FCM simulado solo se ejecutan con `FIRESTORE_EMULATOR_HOST` y `GCLOUD_PROJECT=demo-guerrero-audit`; el script de auditoría Android prepara ese emulador. Nunca usar credenciales de producción para esas pruebas.

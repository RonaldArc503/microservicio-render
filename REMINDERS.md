# Recordatorios de corte

El módulo `reminders.js` emite una broma en los días calendario 6, 7, 8 y 11 desde el último corte confirmado de lealtad. America/El_Salvador; el corte es día 0. Termina después del día 11 y reinicia con otro corte/canje. La pausa se conserva entre cortes. Servicios con `countsAsHaircut=false` y visitas corregidas se excluyen.

## Programación sin un servicio de pago de Render

- Workflow: `.github/workflows/cut-reminders.yml`, ejecutor estándar `ubuntu-latest`. El repositorio es público, por lo que ese ejecutor no genera cargo de GitHub Actions.
- Horario diario: `0 16 * * *`, 10:00 El Salvador. GitHub puede retrasar una ejecución; no se promete puntualidad exacta.
- La programación solo opera desde la rama predeterminada. El workflow está desactivado hasta establecer la variable de repositorio `HAIRCUT_REMINDERS_ENABLED=true` y configurar el secreto `FIREBASE_SERVICE_ACCOUNT` con una credencial Firebase Admin autorizada para Firestore y FCM. No incluir la credencial en el código.
- La ejecución manual en GitHub Actions comprueba lectura de Firestore y valida FCM sin entregar avisos ni escribir reclamaciones. Solo el evento programado envía recordatorios y requiere la variable de activación.
- No se crea un cron de pago en Render. Render conserva el web service para preferencias y validación de avisos.
- FCM HTTP v1 debe estar habilitado en el mismo proyecto de la app. Las operaciones normales de Firestore conservan sus cuotas de uso.

## Integración

`POST /api/reminders/preferences` exige Firebase Auth y admite `action` (`enable`, `pause`, `sync`, `detach`), `installationId` y `token` para enable/sync. Solo el cliente puede activar. El UID sale del token Firebase, nunca del body. Un sync no activa ni toma el lugar de otro dispositivo. Activar elige el teléfono y genera una revisión nueva; pausar afecta a toda la cuenta.

`POST /api/reminders/validate` exige Firebase Auth, `installationId` y `key`; devuelve `valid` y el texto si el aviso aún corresponde. Android debe usar mensajes FCM de datos y validar antes de mostrar. No usar un payload `notification` que Android muestre automáticamente y pueda saltarse la pausa.

Cada corte/día se reclama una sola vez en una transacción antes de llamar a FCM. No se reintenta ese aviso después de un resultado incierto; un fallo puede perder el aviso, pero no generar reenvíos promocionales duplicados. Los tokens inválidos se retiran. Los mensajes caducan en cuatro horas, no se acumulan avisos perdidos y se muestran solo entre las 10:00 y las 18:59 de El Salvador.

Consultar `docs/RECORDATORIOS_CORTE_2026-12-03.md` en el proyecto Android para el comportamiento completo. La activación requiere publicar backend, reglas y app; no se desplegó el cambio ni se enviaron push reales.

`npm test` incluye pruebas unitarias. Las pruebas Firestore/FCM simulado solo se ejecutan con `FIRESTORE_EMULATOR_HOST` y `GCLOUD_PROJECT=demo-guerrero-audit`; el script de auditoría Android prepara ese emulador. Nunca usar credenciales de producción para esas pruebas.

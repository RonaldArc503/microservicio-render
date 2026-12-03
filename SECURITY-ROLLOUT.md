# Activación de las mejoras de seguridad

El servicio usa Firebase Admin, autenticación Firebase obligatoria y firmas Cloudinary emitidas en servidor. La nueva versión de Android es necesaria para enviar tokens y usar los endpoints nuevos.

1. Usar Node 22 o posterior. Instalar con `npm ci`. `npm test` ejecuta las pruebas unitarias. Las pruebas de integración solo se habilitan con `FIRESTORE_EMULATOR_HOST` y proyecto `demo-guerrero-audit`.
2. Configurar los valores de `.env.example` mediante secretos en Render. Usar una cuenta de servicio Firebase para `guerreroba`; no incluirla en Git.
3. Rotar el secreto Cloudinary que estuvo en APKs anteriores. Configurar un preset firmado, restringido a imágenes de hasta 8 MB y dimensiones razonables, y deshabilitar los presets unsigned antiguos.
4. Los endpoints `/api/media/upload-signature`, `/api/haircuts`, `/api/haircuts/delete` y `/api/generar-corte` exigen Firebase ID token. IA también exige `Idempotency-Key`. Las imágenes deben pertenecer al UID autenticado.
5. Coordinar el despliegue con Android y `firestore.rules`: las reglas nuevas bloquean las escrituras directas de fotos de los APK antiguos. No hay cambios en Cloud Functions.
6. Registrar Play Integrity y la firma de distribución en Firebase App Check; luego exigir App Check con `REQUIRE_APP_CHECK=true`. Mientras el valor sea false, los ID tokens siguen siendo obligatorios, pero la atestación de aplicación aún no lo es. Si se envía un token App Check inválido, se rechaza.

Límites: 4 fotos guardadas por semana, 20 subidas de prueba de IA al día, 24 autorizaciones de subida totales al día, 5 generaciones al día por usuario (configurable), 4 generaciones activas por proceso (configurable). Las cuotas de usuario se comparten entre instancias mediante Firestore; el límite de trabajos activos es por instancia. Las solicitudes excedentes reciben 429. Los intentos de IA fallidos consumen la cuota para evitar reintentos costosos ilimitados.

No se ha cambiado la configuración ni se ha desplegado este código en el servicio real. No se ha revocado el secreto expuesto. La prueba HTTP de 200 solicitudes usa un proveedor simulado y no demuestra capacidad de Render o Fal.ai en producción.

Las fotos antiguas carecen de propiedad verificable del archivo: el endpoint las retira del expediente y del Muro, pero devuelve `assetDeleted:false` y conserva su archivo remoto para revisión administrativa. Las fotos nuevas sí se eliminan físicamente tras verificar su `publicId` y propietario. No se debe autorizar un borrado físico basándose solamente en una URL escrita por un cliente antiguo.

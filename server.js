require('dotenv').config();
const { createApp } = require('./app');
const required = ['FAL_KEY', 'CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET', 'CLOUDINARY_UPLOAD_PRESET'];
const missing = required.filter(name => !process.env[name]);
if (!process.env.FIREBASE_SERVICE_ACCOUNT && !process.env.GOOGLE_APPLICATION_CREDENTIALS) missing.push('FIREBASE_SERVICE_ACCOUNT or GOOGLE_APPLICATION_CREDENTIALS');
if (missing.length) throw new Error(`Missing server configuration: ${missing.join(', ')}`);
createApp().listen(process.env.PORT || 3000, () => console.log('Guerrero service ready'));

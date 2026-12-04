// Run on your own computer:  npm install && npm start   (Vercel does not use this file)
const path = require('path');
const express = require('express');
const api = require('./lib/app');

const app = express();
app.use(api);
app.use(express.static(path.join(__dirname, 'public')));
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Attendance running on http://localhost:${PORT}`));

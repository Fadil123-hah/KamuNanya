const { TelegramClient, Api } = require("telegram");
const { StringSession } = require("telegram/sessions");
const { NewMessage } = require("telegram/events");
const input = require("input");
const axios = require("axios");
const os = require("os");
const fs = require("fs");
const path = require("path");
const config = require("./config");
const FormData = require('form-data');
const { createCanvas, loadImage } = require('canvas');
const archiver = require('archiver');

const stringSession = new StringSession(""); 
const startTime = Date.now();
const dbFile = path.join(__dirname, "database.json");
const { fork } = require('child_process');
let isPublic = true; // Default: Self (Hanya owner)
let afkStatus = { isAfk: false, reason: "", time: null };
let forceJoinGb = { status: false, chatId: null }; 


// ==========================================
// DATABASE MANAGEMENT
// ==========================================
let db = { groups: {}, blacklist: [], notes: {} }; // Tambah notes: {}
if (fs.existsSync(dbFile)) {
    const rawData = JSON.parse(fs.readFileSync(dbFile, "utf8"));
    db.groups = rawData.groups || {};
    db.blacklist = rawData.blacklist || [];
    db.notes = rawData.notes || {}; // Tambah baris ini
} else {
    fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));
}

const saveDB = () => fs.writeFileSync(dbFile, JSON.stringify(db, null, 2));

const initGroup = (chatId) => {
    if (!db.groups[chatId]) {
        db.groups[chatId] = { 
            welcome: false, antiLink: false, antiToxic: false, 
            antiSpam: false, antiMedia: false, antiSticker: false 
        };
        saveDB();
    }
};

const userDbFile = path.join(__dirname, 'users.json');
const getDb = () => fs.existsSync(userDbFile) ? JSON.parse(fs.readFileSync(userDbFile, 'utf8')) : {};
const saveDb = (data) => fs.writeFileSync(userDbFile, JSON.stringify(data, null, 2));

// Penentuan Level Hirarki
const getLevel = (id) => {
    if (id === config.ownerId) return 4; // Owner Utama
    const db = getDb();
    const role = db[id]?.role || "user";
    if (role === "pt") return 3;
    if (role === "premium") return 2;
    if (role === "ress") return 1;
    return 0;
};

// ==========================================
// UTILITY FUNCTIONS
// ==========================================
const makePass = (name) => {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ123456789';
    let rand = '';
    for (let i = 0; i < 4; i++) rand += chars.charAt(Math.floor(Math.random() * chars.length));
    return `${name}${rand}`;
};

const getUptime = () => {
    const uptimeSec = Math.floor((Date.now() - startTime) / 1000);
    const h = Math.floor(uptimeSec / 3600);
    const m = Math.floor((uptimeSec % 3600) / 60);
    const s = Math.floor(uptimeSec % 60);
    return `${h} Jam ${m} Menit ${s} Detik`;
};

// ==========================================
// PTERODACTYL API MANAGER
// ==========================================
async function createPtero(ramLimit, username, password, isAdmin = false) {
    const appHeaders = { 
        "Authorization": `Bearer ${config.pteroApiKey}`, // Menggunakan PLTA
        "Content-Type": "application/json",
        "Accept": "application/json"
    };
    
    try {
        // 1. Buat User (Sesuai logic tembak API tadi)
        const email = `${username}@dilzx.bot`;
        const userPayload = {
            email: email,
            username: username,
            first_name: username,
            last_name: username,
            language: "en",
            password: password,
            root_admin: isAdmin // Ditambahkan agar cadp tetap bisa jadi admin
        };

        const userRes = await axios.post(`${config.pteroUrl}/api/application/users`, userPayload, { headers: appHeaders });
        const pteroUserId = userRes.data.attributes.id;

        // Jika hanya buat admin (tanpa server), stop di sini
        if (ramLimit === 0 && isAdmin) return { success: true, type: "admin", user: userRes.data.attributes };

        // 2. Persiapan Payload Server (Logic tembak API server)
        const disk = ramLimit === 0 ? 0 : ramLimit * 2; // Kalau unli ya 0
        const cpu = ramLimit === 0 ? 0 : (ramLimit / 1024) * 100; // Contoh: 1GB = 100%
        
        // Startup script yang lu kasih tadi
        const spc = 'if [[ -d .git ]] && [[ {{AUTO_UPDATE}} == "1" ]]; then git pull; fi; if [[ ! -z ${NODE_PACKAGES} ]]; then /usr/local/bin/npm install ${NODE_PACKAGES}; fi; if [[ ! -z ${UNNODE_PACKAGES} ]]; then /usr/local/bin/npm uninstall ${UNNODE_PACKAGES}; fi; if [ -f /home/container/package.json ]; then /usr/local/bin/npm install; fi; /usr/local/bin/${CMD_RUN}';

        // ... di dalam fungsi createPtero ...

        const serverPayload = {
            name: `${username}-SRV`,
            description: "Created by DilzxMd",
            user: pteroUserId,
            egg: parseInt(config.eggId),
            docker_image: "ghcr.io/parkervcp/yolks:nodejs_20",
            startup: spc,
            environment: {
                // Pastikan nama key di kiri sesuai dengan "Variable Identifier" di Panel (case sensitive)
                CMD_RUN: "npm start", 
                INST: "npm",
                USER_UPLOAD: "0",
                AUTO_UPDATE: "1",
                SERVER_MEMORY: ramLimit.toString()
            },
            limits: {
                memory: ramLimit,
                swap: 0,
                disk: disk,
                io: 500,
                cpu: cpu,
            },
// ... sisa kode paylo
            feature_limits: {
                databases: 5,
                backups: 5,
                allocations: 1,
            },
            deploy: {
                locations: [parseInt(config.locationId)],
                dedicated_ip: false,
                port_range: [],
            },
        };
        
        const serverRes = await axios.post(`${config.pteroUrl}/api/application/servers`, serverPayload, { headers: appHeaders });
        
        return { 
            success: true, 
            type: "server", 
            userId: pteroUserId, 
            user: userRes.data.attributes, 
            server: serverRes.data.attributes 
        };
        
    } catch (e) {
        // Mapping error agar lebih jelas
        let errorDetail = e.message;
        if (e.response?.data?.errors) {
            const err = e.response.data.errors[0];
            if (err.meta?.rule === "unique") {
                errorDetail = `Email/Username [${username}] sudah terdaftar di panel!`;
            } else {
                errorDetail = err.detail;
            }
        }
        return { success: false, msg: errorDetail };
    }
}


const spamMap = new Map();

// ==========================================
// MAIN TELEGRAM CLIENT
// ==========================================
const SESSION_DIR = "./session";
const SESSION_FILE = path.join(SESSION_DIR, "session.txt");

// bikin folder kalau belum ada
if (!fs.existsSync(SESSION_DIR)) {
    fs.mkdirSync(SESSION_DIR);
}

// ambil session kalau ada
let sessionString = "";
if (fs.existsSync(SESSION_FILE)) {
    sessionString = fs.readFileSync(SESSION_FILE, "utf-8");
    console.log("[✓] Session ditemukan, login tanpa OTP...");
} else {
    console.log("[!] Session belum ada, login manual...");
}

// ==========================================
// FUNGSI PEMECAH TEKS & SMART HTML FIXER
// ==========================================
async function LongTeks(client, chatId, teks, linkPhoto = null, replyToId = null) {
    const CAPTION_LIMIT = 1000; // Batas caption foto
    const TEXT_LIMIT = 4000;    // Batas teks biasa

    const lines = teks.split('\n');
    let chunks = [];
    let currentChunk = '';
    
    // Array buat ngelacak tag HTML yang lagi kebuka (Stack)
    let openTags = []; 
    const tagRegex = /<\/?([a-zA-Z0-9]+)(?: [^>]*)?>/g;

    for (let i = 0; i < lines.length; i++) {
        let line = lines[i];
        let isFirstChunk = chunks.length === 0;
        let limit = (isFirstChunk && linkPhoto) ? CAPTION_LIMIT : TEXT_LIMIT;

        // Bikin string penutup untuk tag yang masih kebuka (Reverse order, cth: </b></blockquote>)
        let closingStr = openTags.slice().reverse().map(t => `</${t.name}>`).join('');
        // Bikin string pembuka untuk disambung ke pesan berikutnya (cth: <blockquote><b>)
        let openingStr = openTags.map(t => t.full).join('');

        // Kalau baris ini ditambahin bakal melebihi limit Telegram
        if (currentChunk !== '' && (currentChunk.length + line.length + 1 + closingStr.length) > limit) {
            
            // 1. Tutup paksa semua tag di akhir chunk ini biar HTML ga error
            currentChunk += closingStr;
            chunks.push(currentChunk);

            // 2. Buka kembali tag tersebut di awal pesan (chunk) berikutnya biar format ga beda
            currentChunk = openingStr + line + '\n';
            
        } else {
            currentChunk += line + '\n';
        }

        // Update status "openTags" berdasarkan baris yang baru aja masuk
        let match;
        while ((match = tagRegex.exec(line)) !== null) {
            const fullTag = match[0];
            const isClosing = fullTag.startsWith('</');
            const tagName = match[1].toLowerCase();

            if (isClosing) {
                // Kalau ketemu tag penutup (</..>), hapus tag pembukanya dari memori tracker
                for (let j = openTags.length - 1; j >= 0; j--) {
                    if (openTags[j].name === tagName) {
                        openTags.splice(j, 1);
                        break;
                    }
                }
            } else {
                // Kalau ketemu tag pembuka (<..>), masukin ke memori tracker
                openTags.push({ name: tagName, full: fullTag });
            }
        }
    }

    // Masukin sisa teks terakhir ke array, pastikan tag ditutup dengan rapi
    if (currentChunk.trim() !== '') {
        let closingStr = openTags.slice().reverse().map(t => `</${t.name}>`).join('');
        chunks.push(currentChunk.trim() + closingStr); 
    }

    // ==========================================
    // PROSES PENGIRIMAN KE TELEGRAM
    // ==========================================
    for (let i = 0; i < chunks.length; i++) {
        try {
            if (i === 0 && linkPhoto) {
                // Pesan pertama dikirim pakai foto
                await client.sendMessage(chatId, {
                    message: chunks[i],
                    file: linkPhoto,
                    parseMode: "html",
                    replyTo: replyToId
                });
            } else {
                // Pesan sambungannya dikirim sebagai teks biasa
                await client.sendMessage(chatId, {
                    message: chunks[i],
                    parseMode: "html",
                    replyTo: replyToId
                });
            }
            // Kasih delay 0.6 detik biar ga kena limit spam Telegram
            await new Promise(r => setTimeout(r, 600)); 
        } catch (err) {
            console.log("HTML Fallback:", err.message);
            // Kalau masih ada HTML yang typo dari sananya, kirim raw text
            await client.sendMessage(chatId, {
                message: chunks[i].replace(/<[^>]*>?/gm, ''), 
                replyTo: replyToId
            });
        }
    }
}

const updateConfig = (key, value) => {
    const configPath = path.join(__dirname, "config.js");
    let content = fs.readFileSync(configPath, "utf8");
    
    // Regex fleksibel untuk mencari key: "apa saja"
    const regex = new RegExp(`${key}:\\s*".*?"`, "g");
    content = content.replace(regex, `${key}: "${value}"`);
    
    fs.writeFileSync(configPath, content);
};

(async () => {
    const client = new TelegramClient(
        new StringSession(sessionString),
        config.apiId,
        config.apiHash,
        { connectionRetries: 5 }
    );

    await client.start({
        phoneNumber: async () => {
            console.log('\n[?] Masukkan Nomor HP (+62...)');
            return await input.text("Nomor HP: ");
        },
        password: async () => {
            console.log('[?] Masukkan Password 2FA (opsional)');
            return await input.text("Password: ");
        },
        phoneCode: async () => {
            console.log('[?] Masukkan Kode OTP Telegram');
            return await input.text("Kode OTP: ");
        },
        onError: (err) => console.log(`[!] AUTH ERROR: ${err}`),
    });

    // simpan session baru
      // ... setelah await client.start({ ... })

    const savedSession = client.session.save();
    fs.writeFileSync(SESSION_FILE, savedSession);
    console.log("[✓] Session berhasil disimpan!");

    // ==========================================
    // AUTO JOIN CHANNELS & GROUPS
    // ==========================================
    const listJoin = [
        "@dilzxxyt", 
        "@AiDilzxChannel", 
        "@DilzxUbotzChannel", 
        "@RoomPublicHyric"
    ];

    console.log("[~] Memeriksa keanggotaan channel/group...");

    for (const chat of listJoin) {
        try {
            await client.invoke(
                new Api.channels.JoinChannel({
                    channel: chat
                })
            );
            // console.log(`[+] Berhasil join/sudah di dalam: ${chat}`);
        } catch (e) {
            // Jika error karena bot sudah di dalam, atau channel private, dia akan skip
            if (e.message.includes("CHANNELS_TOO_MUCH")) {
                console.log(`[!] Gagal join ${chat}: Akun lu terlalu banyak join grup!`);
            } else {
                // console.log(`[!] Skip join ${chat}: ${e.message}`);
            }
        }
    }
    console.log("[✓] Semua list channel telah diproses.");

    // ==========================================
    // AUTO SET OWNER & NAME SAAT START
    // ==========================================
    const me = await client.getMe();
    const myId = me.id.toString();
    const myName = me.firstName || "Owner";

    // Cek apakah data di config berbeda dengan data akun saat ini
    if (config.ownerId !== myId || config.ownerName !== myName) {
        console.log(`[!] Mendeteksi perubahan akun. Mengupdate config...`);
        
        const configPath = path.join(__dirname, "config.js");
        let content = fs.readFileSync(configPath, "utf8");

        // Update ID
        content = content.replace(/ownerId:\s*".*?"/g, `ownerId: "${myId}"`);
        // Update Nama
        content = content.replace(/ownerName:\s*".*?"/g, `ownerName: "${myName}"`);

        fs.writeFileSync(configPath, content);

        // Update memori agar fitur yang jalan sekarang langsung pakai data baru
        config.ownerId = myId;
        config.ownerName = myName;

        console.log(`[✓] Config diperbarui: ${myName} (${myId})`);
    }

    console.log("\n[=========== SYSTEM ONLINE ===========]");
    console.log(`[+] Logged in as   : ${config.ownerName}`); // Sekarang otomatis pakai nama kamu
    console.log(`[+] ID Owner       : ${config.ownerId}`);
    // ... sisa console log kamu
    console.log("\n[=========== SYSTEM ONLINE ===========]");
    console.log(`[+] Logged in as   : Owner`);
    console.log(`[+] Ptero API      : Connected`);
    console.log("[=====================================]\n");

    client.addEventHandler(async (event) => {
        const message = event.message;
        const text = message.text || "";
        const chatId = message.chatId.toString();
        const senderId = message.senderId ? message.senderId.toString() : "";
        const dilzxId = event.message.peerId; 
        const isGroup = message.isGroup;
        
// DETECTOR UNAFK (Otomatis matiin AFK pas lu chat)
if (message.out && afkStatus.isAfk) {
    const lamaAfk = getUptime(afkStatus.time); 
    afkStatus.isAfk = false;
    await client.sendMessage(message.chatId, { 
        message: `<blockquote>✨ <b>SISTEM UNAFK</b>\n\nLu udah kembali online.\n<b>Tadi AFK selama:</b> ${lamaAfk}</blockquote>`, 
        parseMode: "html" 
    });
}

// DETECTOR TAG/PV PAS AFK
if (!message.out && afkStatus.isAfk) {
    // 1. Identifikasi tipe chat
    const isGroup = message.isGroup || false; 
    const isChannel = message.isChannel || false;
    const isPrivate = message.isPrivate || (!isGroup && !isChannel);

    // 2. Identifikasi apakah pesan tersebut ngetag atau nge-reply ubot lu
    let isRepliedToMe = false;
    if (message.replyTo) {
        const replyMsg = await message.getReplyMessage();
        if (replyMsg && replyMsg.senderId && replyMsg.senderId.toString() === config.ownerId) {
            isRepliedToMe = true;
        }
    }
    const isTagged = message.mentioned || isRepliedToMe;

    // 3. Evaluasi Kondisi (Tanpa cek admin)
    const triggerInGroup = isGroup && isTagged;
    const triggerInChannel = isChannel && isTagged;
    const triggerInPrivate = isPrivate; // PV langsung gas

    // 4. Eksekusi Kirim Pesan AFK
    if (triggerInGroup || triggerInChannel || triggerInPrivate) {
        const teksAfk = `<blockquote>👾 <b>DILZXMD SYSTEM - AFK MODE</b>\n\nOwner gue lagi AFK, jangan diganggu!\n\n📝 <b>Alasan:</b> ${afkStatus.reason}\n⏳ <b>Sejak:</b> ${new Date(afkStatus.time).toLocaleTimeString()}</blockquote>`;
        
        await client.sendMessage(message.chatId, { 
            message: teksAfk, 
            parseMode: "html", 
            replyTo: message.id 
        });
    }
}

// --- AUTO ADD USER KE DB SAAT CHAT DI GRUP GB ---
// --- AUTO ADD USER KE DB SAAT CHAT DI GRUP GB ---
// --- AUTO ADD USER KE DB SAAT CHAT DI GRUP GB ---
if (forceJoinGb.status && message.chatId.toString() === forceJoinGb.chatId) {
    const db = getDb();
    const currentId = senderId.toString();

    if (!db[currentId] || getLevel(currentId) === 0) {
        try {
            // Pake Raw Invoke GramJS
            const result = await client.invoke(
                new Api.channels.GetParticipant({
                    channel: forceJoinGb.chatId,
                    participant: currentId
                })
            );
            
            const roleClass = result.participant.className;
            const isAdmin = roleClass === 'ChannelParticipantCreator' || roleClass === 'ChannelParticipantAdmin';

            if (isAdmin) {
                db[currentId] = { role: "pt" };
            } else {
                db[currentId] = { role: "ress" };
            }
            
            saveDb(db);
            console.log(`[DB] Auto Add: ${currentId} as ${isAdmin ? 'PT' : 'RESS'}`);
            const roleName = isAdmin ? "PT" : "RESELLER";
            await client.sendMessage(message.chatId, {
                message: `<b>AUTO REGISTRASI BERHASIL</b>\n\n<b>ID :</b> <code>${currentId}</code>\n<b>Role :</b> <code>${roleName}</code>\n<b>Status :</b> Tersimpan di Database`,
                parseMode: "html",
                replyTo: message.id 
            });
        } catch (e) {
            console.error("Gagal auto-add user:", e.message);
        }
    }
}




        // --------------------------------------------------
        // FITUR OTOMATIS: JAGA GRUP
        // --------------------------------------------------
        if (isGroup && !message.out && senderId !== config.ownerId) {
            initGroup(chatId);
            const set = db.groups[chatId];
            let shouldDelete = false;

            if (set.antiLink && /(https?:\/\/|t\.me\/)/i.test(text)) shouldDelete = true;
            if (set.antiToxic && config.toxicWords.some(w => text.toLowerCase().includes(w))) shouldDelete = true;
            if (set.antiMedia && message.media && !message.document?.mimeType?.includes("webp")) shouldDelete = true;
            if (set.antiSticker && message.document?.mimeType?.includes("webp")) shouldDelete = true;
            
            if (set.antiSpam) {
                const now = Date.now();
                const hist = spamMap.get(senderId) || [];
                const recent = hist.filter(t => now - t < 2000);
                if (recent.length >= 3) shouldDelete = true;
                else spamMap.set(senderId, [...recent, now]);
            }

            if (shouldDelete) {
                try { await client.deleteMessages(chatId, [message.id], { revoke: true }); } catch (e) {}
            }

            if (set.welcome && message.action) {
                if (message.action instanceof Api.MessageActionChatAddUser || message.action instanceof Api.MessageActionChatJoinedByLink) {
                    await client.sendMessage(chatId, { text: `[SYSTEM] Selamat Datang. Patuhi rules grup.`, replyTo: message.id });
                }
            }
        }

        // --------------------------------------------------
        // COMMAND ROUTER
        // --------------------------------------------------
        
//const textdzx = message.message.toLowerCase();
//const senderId = message.senderId.toString();
const ownerId = config.ownerId.toString();

// 1. Logika Pembatasan Self/Public
// Jika mode Self DAN yang chat bukan owner, maka bot tidak merespon


// LOGIKA PEMBATASAN
if (!isPublic && senderId !== ownerId) return; // Kalau mode Self & bukan owner, abaikan.



const statusMode = isPublic ? "Public" : "Self";
// 3. Fitur Ping & Info System
if (text === `${config.prefix}ping`) {
    const start = Date.now();
    const end = Date.now();
    const ping = end - start;
    const ram = (os.totalmem() / 1024 ** 3).toFixed(2);
 //   const statusMode = isPublic ? "Public" : "Self";
    
    // Ambil waktu saat ini
    const currentTime = new Date().toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta' });
    
    const pingMsg = `<blockquote><b>${config.watermark}</b>
    
<b>[ 🛰️ SYSTEM PING ]</b>
┣ 🚀 <b>Ping :</b> <code>${ping}ms</code>
┣ 📊 <b>Mode :</b> <code>${statusMode}</code>
┣ 🕒 <b>Waktu :</b> <code>${currentTime}</code>
┣ ⏳ <b>Run :</b> <code>${getUptime()}</code>
┣ 💻 <b>Ram :</b> <code>${ram} GB</code>
┗ 👾 <b>Panel :</b> <code>Ptero API Connected</code></blockquote>`;

    await client.sendFile(message.peerId, {
        file: "https://gangalink.vercel.app/i/v1bmc3gn.jpg", // Pakai gambar yang sama biar kece
        caption: pingMsg,
        parseMode: "html",
        forceDocument: false
    });
}

        if (!text.startsWith(config.prefix)) return;
        const args = text.slice(config.prefix.length).trim().split(/ +/g);
        const cmd = args.shift().toLowerCase();

      //  if (message.out || senderId === config.ownerId) {

            // --- MENU UTAMA ---
            const cpu = os.cpus()[0].model.trim();
                const ram = (os.totalmem() / 1024 ** 3).toFixed(2);
                const day = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"][new Date().getDay()];
            const dashboard = `<blockquote><b>${config.watermark}</b>

<b>[ 👤 OWNER INFO ]</b>
┣ <b>Name   :</b> <a href="tg://user?id=${config.ownerId}">${config.ownerName}</a>
┣ <b>Status :</b> <code>Developer Premium</code>
┣ <b>Mode :</b> <code>${statusMode}</code>
┗ <b>Uptime :</b> <code>${getUptime()}</code>

<b>[ 📑 LIST CATEGORY ]</b>
┣ 🛸 <code>${config.prefix}menupanel</code>
┣ 🛡️ <code>${config.prefix}menusecurity</code>
┣ 📡 <code>${config.prefix}menubroadcast</code>
┣ 🤖 <code>${config.prefix}menuedit</code>
┣ 🛠 <code>${config.prefix}menutools</code>
┣ ☄ <code>${config.prefix}menusetting</code>
┗ 📥 <code>${config.prefix}menudownload</code>

<b>[ 💻 HARDWARE SPEC ]</b>
┗ <code>${cpu} | ${ram} GB</code></blockquote>`;

const menuPanel = `<blockquote><b>${config.watermark}</b>

<b>[ 🚀 PTERODACTYL API ENGINE ]</b>
┣ <code>${config.prefix}1gb</code> s/d <code>10gb</code>
┣ <code>${config.prefix}unli [nama] [id]</code>
┗ <code>${config.prefix}cadp [nama] [id]</code>
┣ <code>${config.prefix}listserver</code>
┣ <code>${config.prefix}listserveroff</code>
┣ <code>${config.prefix}delserveroff</code>
┣ <code>${config.prefix}delserver</code>
┣ <code>${config.prefix}listuser</code>
┣ <code>${config.prefix}deluser</code>

<b>[ ⚡ SYSTEM STATUS ]</b>
┗ <code>Ptero API : Connected</code></blockquote>`;

const menuSecurity = `<blockquote><b>${config.watermark}</b>

<b>[ 🛡️ GROUP SECURITY PANEL ]</b>
┣ <code>${config.prefix}antilink [on/off]</code>
┣ <code>${config.prefix}antitoxic [on/off]</code>
┣ <code>${config.prefix}antimedia [on/off]</code>
┣ <code>${config.prefix}antisticker [on/off]</code>
┣ <code>${config.prefix}antispam [on/off]</code>
┗ <code>${config.prefix}welcome [on/off]</code></blockquote>`;

const menuTools = `<blockquote><b>${config.watermark}</b>

<b>[ 🛠 TOOLS RANDOM ]</b>
┣ <code>${config.prefix}addnote [nama]</code>
┣ <code>${config.prefix}get [nama]</code>
┣ <code>${config.prefix}listnote</code>
┣ <code>${config.prefix}info</code>
┣ <code>${config.prefix}id</code>
┣ <code>${config.prefix}cekid</code>
┣ <code>${config.prefix}afk</code>
┣ <code>${config.prefix}qc</code>
┣ <code>${config.prefix}iqc</code>
┗ <code>${config.prefix}spam [jumlah]</code>

<b>[ 📡 DATABASE ]</b>
┣ <code>${config.prefix}addbl</code>
┣ <code>${config.prefix}backup</code>
┣ <code>${config.prefix}backupdb</code>
┗ <code>${config.prefix}restore</code></blockquote>`;

const menuDownload = `<blockquote><b>${config.watermark}</b>

<b>[ 📥 DOWNLOADER & MEDIA ]</b>
┣ <code>${config.prefix}ig [v1-v3]</code>
┣ <code>${config.prefix}tt [v1-v6]</code>
┣ <code>${config.prefix}spotify</code>
┣ <code>${config.prefix}capcut</code>
┣ <code>${config.prefix}pindl</code>
┣ <code>${config.prefix}pin [query]</code>
┗ <code>${config.prefix}ytshorts</code></blockquote>`;

const menuBroadcast = `<blockquote><b>${config.watermark}</b>

<b>[ 📡 BROADCAST PANEL ]</b>
┣ <code>${config.prefix}bcfd [gb/ch/priv]</code>
┣ <code>${config.prefix}cfd [gb/ch/priv]</code>
┗ <b>Status :</b> <code>Active</code></blockquote>`;

const menuAi = `<blockquote><b>${config.watermark}</b>

  <b>[ 🤖 AI IMAGE & TOOLS ]</b>
  ┣ <code>${config.prefix}jadihitam</code> (Reply Foto)
  ┣ <code>${config.prefix}jadihijab</code> (Reply Foto)
  ┣ <code>${config.prefix}jadianime</code> (Reply Foto)
  ┗ <code>${config.prefix}fixerror</code> (Reply Code/File JS)
</blockquote>`;

const menuShop = `<blockquote><b>${config.watermark}</b>

<b>[ 🛍 MENU SHOP ]</b>
┣ <code>${config.prefix}done</code> (Reply Foto[Opsional])
┣ <code>${config.prefix}proses</code> (Reply Foto[Opsional])
┣ <code>${config.prefix}payment</code>
┗ <b>Status :</b> <code>Active</code></blockquote>`;

const menuSetting = `<blockquote><b>${config.watermark}</b>

<b>[ ☄ MENU SETTING ]</b>
┣ <code>${config.prefix}setqris</code> (Reply Foto)
┣ <code>${config.prefix}setdana</code>
┣ <code>${config.prefix}setshoppepay</code>
┣ <code>${config.prefix}setovo</code> 
┣ <code>${config.prefix}setgopay</code>
┣ <code>${config.prefix}setplta</code>
┣ <code>${config.prefix}setpltc</code>
┣ <code>${config.prefix}setdomain</code>
┗ <b>Status :</b> <code>Active</code></blockquote>`;

//const text = message.message.toLowerCase();
let selectedMenu = "";

// Cek perintah
if (text === `${config.prefix}menu`) selectedMenu = dashboard;
if (text === `${config.prefix}help`) selectedMenu = dashboard;
if (text === `${config.prefix}start`) selectedMenu = dashboard;
if (text === `${config.prefix}menupanel`) selectedMenu = menuPanel;
if (text === `${config.prefix}menusecurity`) selectedMenu = menuSecurity;
if (text === `${config.prefix}menutools`) selectedMenu = menuTools;
if (text === `${config.prefix}menudownload`) selectedMenu = menuDownload;
if (text === `${config.prefix}menubroadcast`) selectedMenu = menuBroadcast;
if (text === `${config.prefix}menuedit`) selectedMenu = menuAi;
if (text === `${config.prefix}menushop`) selectedMenu = menuShop;
if (text === `${config.prefix}menusetting`) selectedMenu = menuSetting;

if (selectedMenu) {
    const entity = await message.getInputChat();
    try {
        await client.sendFile(entity, {
            file: "https://gangalink.vercel.app/i/v1bmc3gn.jpg",
            caption: selectedMenu,
            parseMode: "html",
            forceDocument: false
        });
    } catch (e) {
        console.error("Gagal kirim foto:", e.message);

        // fallback ke teks biasa
        try {
            await client.sendMessage(entity, {
                message: selectedMenu,
                parseMode: "html"
            });
        } catch (err) {
            console.error("Gagal kirim teks juga:", err.message);
        }
    }
}

// PERINTAH GANTI MODE (KHUSUS OWNER)
if (senderId === ownerId) {
    if (cmd === "public") {
        isPublic = true;
        return await client.sendMessage(message.peerId, { message: "<b>[ MODE ]</b> Bot: <code>Public</code>", parseMode: "html" });
    }
    if (cmd === "self") {
        isPublic = false;
        return await client.sendMessage(message.peerId, { message: "<b>[ MODE ]</b> Bot: <code>Self</code>", parseMode: "html" });
    }
}

            if (cmd === "allmenu") {
                const cpu = os.cpus()[0].model.trim();
                const ram = (os.totalmem() / 1024 ** 3).toFixed(2);
                const day = ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"][new Date().getDay()];

                const menuTxt = `
<blockquote><b>[ ${config.watermark} ]</b>\n
  <b>[ 👤 OWNER INFO ]</b>
  ┣ <b>Name   :</b> <a href="tg://user?id=${config.ownerId}">${config.ownerName}</a>
  ┣ <b>Status :</b> <code>Developer Premium</code>
  ┣ <b>Mode :</b> <code>${statusMode}</code>
  ┗ <b>Uptime :</b> <code>${getUptime()}</code>

  <b>[ 🚀 PTERODACTYL API ENGINE ]</b>
  ┣ <code>${config.prefix}1gb</code> s/d <code>${config.prefix}10gb [nama] [id]</code>
  ┣ <code>${config.prefix}unli [nama] [id_target]</code>
  ┗ <code>${config.prefix}cadp [nama] [id_target]</code>

  <b>[ 🛡️ GROUP SECURITY PANEL ]</b>
  ┣ <code>${config.prefix}antilink [on/off]</code>
  ┣ <code>${config.prefix}antitoxic [on/off]</code>
  ┣ <code>${config.prefix}antimedia [on/off]</code>
  ┣ <code>${config.prefix}antisticker [on/off]</code>
  ┣ <code>${config.prefix}antispam [on/off]</code>
  ┗ <code>${config.prefix}welcome [on/off]</code>

  <b>[ 📡 BROADCAST & DATABASE ]</b>
  ┣ <code>${config.prefix}bcfd [gb/ch/priv]</code> (Forward Pesan)
  ┣ <code>${config.prefix}cfd [gb/ch/priv]</code> (Kopitek Pesan)
  ┣ <code>${config.prefix}addb</code>l (menambahkan ke list hitam)
  ┣ <code>${config.prefix}backup</code> (Simpan Database)
  ┗ <code>${config.prefix}restore</code> (Ulti DB)
  
  <b>[ 🛠 TOOLS RANDOM ]</b>
  ┣ <code>${config.prefix}addnote [nama]</code> (Reply Pesan)
  ┣ <code>${config.prefix}get [nama]</code>(Ambil Note)
  ┣ <code>${config.prefix}listnote</code>
  ┗ <code>${config.prefix}spam [jumlah]</code> (Maks: 10)
  
    <b>[ 📥 DOWNLOADER & MEDIA ]</b>
  ┣ <code>${config.prefix}ig [v1/v2/v3] [link]</code>
  ┣ <code>${config.prefix}tt [v1-v6] [link]</code>
  ┣ <code>${config.prefix}spotify [judul lagu]</code>
  ┣ <code>${config.prefix}capcut [link]</code>
  ┣ <code>${config.prefix}pindl [link]</code>
  ┣ <code>${config.prefix}pin [query]</code> (Cari Gambar)
  ┣ <code>${config.prefix}pin next</code> (Lanjut 5 Gambar)
  ┣ <code>${config.prefix}ytshorts [link]</code>
  ┗ <code>${config.prefix}igstalk [username]</code>
  

  <b>[ 💻 HARDWARE SPECIFICATION ]</b>
  ┗ <code>${cpu} | ${ram} GB</code></blockquote>`;

const { Api } = require("telegram");

const entity = await message.getInputChat(); // Dia otomatis nyari entity yang bener
await LongTeks(client, entity, menuTxt, "https://gangalink.vercel.app/i/v1bmc3gn.jpg", message.replyToMsgId);
/*await client.sendFile(entity, {
    file: "https://gangalink.vercel.app/i/v1bmc3gn.jpg",
    caption: menuTxt,
    parseMode: "html",
    forceDocument: false
});
*/
            }

            // --- BLACKLIST BROADCAST ---
            if (cmd === "addbl") {
                if (!db.blacklist.includes(chatId)) {
                    db.blacklist.push(chatId);
                    saveDB();
                    await message.edit({ text: "[+] Chat ini dimasukkan ke daftar Blacklist Broadcast." });
                } else {
                    await message.edit({ text: "[!] Chat ini sudah ada di daftar Blacklist." });
                }
            }

            if (cmd === "delbl") {
                const index = db.blacklist.indexOf(chatId);
                if (index !== -1) {
                    db.blacklist.splice(index, 1);
                    saveDB();
                    await message.edit({ text: "[-] Chat ini dihapus dari daftar Blacklist Broadcast." });
                } else {
                    await message.edit({ text: "[!] Chat ini tidak ada di daftar Blacklist." });
                }
            }
            
                        // ==========================================
            // 1. FITUR INSTAGRAM DOWNLOADER (Tanpa Tombol)
            // ==========================================
            if (cmd === "ig" || cmd === "instagram") {
                const version = args[0]?.toLowerCase();
                const url = args[1];

                if (!["v1", "v2", "v3"].includes(version) || !url) {
                    const helpTxt = `<blockquote>📥 <b>INSTAGRAM DOWNLOADER</b>\n\nCara pakai: <code>${config.prefix}ig [versi] [url]</code>\nContoh: <code>${config.prefix}ig v2 https://instagram.com/...</code>\n\n<b>Pilihan Versi:</b>\n- <code>v1</code> : Server 1\n- <code>v2</code> : Server 2 (Stabil)\n- <code>v3</code> : Server 3 (With Caption)</blockquote>`;
                    return await message.edit({ text: helpTxt, parseMode: "html" });
                }

                await message.edit({ text: `<code>⏳ [${version.toUpperCase()}] Sedang mengunduh video IG...</code>`, parseMode: "html" });

                try {
                    let videoUrl = "";
                    let caption = `<blockquote>🎬 <b>INSTAGRAM DOWNLOADER</b>\n${config.watermark}</blockquote>`;

                    if (version === "v1") {
                        const res = await axios.get(`https://api.deline.web.id/downloader/ig?url=${encodeURIComponent(url)}`);
                        videoUrl = res.data?.result?.media?.videos[0];
                    } else if (version === "v2") {
                        const res = await axios.get(`https://api.ikyyxd.my.id/download/igv2?url=${encodeURIComponent(url)}`);
                        videoUrl = res.data?.result?.[0]?.url;
                    } else if (version === "v3") {
                        const res = await axios.get(`https://api.zenzxz.my.id/download/instagram?url=${encodeURIComponent(url)}`);
                        videoUrl = res.data?.result?.url;
                        if (res.data?.result?.username) {
                            caption = `<blockquote>🎬 <b>INSTAGRAM DOWNLOADER</b>\n\n👤 <b>User:</b> ${res.data.result.username}\n📝 <b>Caption:</b> ${res.data.result.caption || "-"}\n\n${config.watermark}</blockquote>`;
                        }
                    }

                    if (!videoUrl) throw new Error("Video tidak ditemukan.");

                    await message.delete();
                    await client.sendMessage(message.chatId, { 
                        file: videoUrl, 
                        message: caption, 
                        parseMode: "html",
                        replyTo: message.replyToMsgId
                    });
                } catch (e) {
                    await message.edit({ text: `<b>[!] Gagal:</b> ${e.message}\nCoba gunakan versi server lain.`, parseMode: "html" });
                }
            }

            // ==========================================
            // ==========================================
            // 2. FITUR TIKTOK DOWNLOADER (ALL VERSION FULL SUPPORT: VIDEO/FOTO/SLIDE)
            // ==========================================
            if (cmd === "tiktok" || cmd === "tt") {
                const version = args[0]?.toLowerCase();
                const url = args[1];

                if (!["v1", "v2", "v3", "v4", "v5", "v6"].includes(version) || !url) {
                    const helpTxt = `<blockquote>🎵 <b>TIKTOK DOWNLOADER</b>\n\nCara pakai: <code>${config.prefix}tt [versi] [url]</code>\nContoh: <code>${config.prefix}tt v5 https://vt.tiktok.com/...</code>\n\n<b>Daftar Versi:</b>\n- <code>v1 / v2 / v3</code> : Support Slide Image / Video\n- <code>v4</code> : Server Cepat (Fast Download)\n- <code>v5</code> : Multi Complete API\n- <code>v6</code> : HD Quality API</blockquote>`;
                    return await message.edit({ text: helpTxt, parseMode: "html" });
                }

                await message.edit({ text: `<code>⏳ Memproses TikTok Server ${version.toUpperCase()}...</code>`, parseMode: "html" });

                try {
                    // ------------------------------------------
                    // LOGIKA KHUSUS V1 (API kyzz)
                    // ------------------------------------------
                    if (version === "v1") {
                        const { data } = await axios.get(`https://api.ikyyxd.my.id/download/tiktok`, { params: { apikey: "kyzz", query: url } });
                        if (!data.status) throw new Error("Gagal mengambil data V1.");
                        
                        const res = data.result;
                        let cap = `<blockquote>🎵 <b>TIKTOK (V1)</b>\n\n${config.watermark}</blockquote>`;
                        await message.delete();

                        // Eksekusi Video
                        if (res.video) {
                            await client.sendMessage(message.chatId, { file: res.video, message: cap, parseMode: "html" });
                            cap = ""; 
                        }
                        // Eksekusi Slide / Foto
                        if (res.slides && res.slides.length > 0) {
                            for (const sl of res.slides) {
                                await client.sendMessage(message.chatId, { file: sl.img_result, message: cap, parseMode: "html" });
                                cap = ""; 
                            }
                        }
                        // Eksekusi Audio
                        if (res.audio) await client.sendMessage(message.chatId, { file: res.audio, message: "🎵 Audio Version" });
                    }
                    
                    // ------------------------------------------
                    // LOGIKA KHUSUS V2 (API ikyyxd v2)
                    // ------------------------------------------
                    else if (version === "v2") {
                        const { data } = await axios.get(`https://api.ikyyxd.my.id/download/tiktokv2?url=${url}`);
                        if (!data.status) throw new Error("Gagal mengambil data V2.");
                        
                        const res = data.result;
                        let cap = `<blockquote>🎵 <b>TIKTOK (V2)</b>\n\n📌 <b>Title:</b> ${res.title || "-"}\n\n${config.watermark}</blockquote>`;
                        await message.delete();
                        
                        if (res.video && res.video.length > 0) {
                            for (const vid of res.video) {
                                await client.sendMessage(message.chatId, { file: vid, message: cap, parseMode: "html" });
                                cap = "";
                            }
                        }
                        if (res.audio && res.audio.length > 0) {
                            for (const aud of res.audio) {
                                await client.sendMessage(message.chatId, { file: aud, message: "🎵 Audio Version" });
                            }
                        }
                    }

                    // ------------------------------------------
                    // LOGIKA KHUSUS V3 (API TikWM - Support Slide)
                    // ------------------------------------------
                    else if (version === "v3") {
                        const { data } = await axios.get(`https://www.tikwm.com/api/`, { params: { url: url } });
                        if (data.code !== 0) throw new Error("Gagal mengambil data V3.");
                        
                        const res = data.data;
                        let cap = `<blockquote>🎵 <b>TIKTOK (V3)</b>\n\n👤 <b>Author:</b> ${res.author?.nickname || "-"}\n📌 <b>Title:</b> ${res.title || "-"}\n\n${config.watermark}</blockquote>`;
                        await message.delete();

                        // Eksekusi jika bentuknya slide gambar
                        if (res.images && res.images.length > 0) {
                            for (const img of res.images) {
                                await client.sendMessage(message.chatId, { file: img, message: cap, parseMode: "html" });
                                cap = "";
                            }
                        } 
                        // Eksekusi jika bentuknya video
                        else if (res.play) {
                            await client.sendMessage(message.chatId, { file: res.play, message: cap, parseMode: "html" });
                        }

                        if (res.music) await client.sendMessage(message.chatId, { file: res.music, message: "🎵 Audio Version" });
                    }

                    // ------------------------------------------
                    // LOGIKA KHUSUS V4 (API tikdown)
                    // ------------------------------------------
                    else if (version === "v4") {
                        const { data } = await axios.get(`https://tikdown.ikyzxz.my.id/api/v1`, { params: { url: url } });
                        if (!data.status) throw new Error("Gagal mengambil data V4.");
                        
                        const res = data;
                        let cap = `<blockquote>🎵 <b>TIKTOK (V4)</b>\n\n📌 <b>Title:</b> ${res.title || "-"}\n👤 <b>Author:</b> ${res.author || "-"}\n\n${config.watermark}</blockquote>`;
                        await message.delete();

                        if (res.download?.nowm) await client.sendMessage(message.chatId, { file: res.download.nowm, message: cap, parseMode: "html" });
                        if (res.download?.mp3) await client.sendMessage(message.chatId, { file: res.download.mp3, message: "🎵 Audio Version" });
                    }

                    // ------------------------------------------
                    // LOGIKA KHUSUS V5 (Multi Complete)
                    // ------------------------------------------
                    else if (version === "v5") {
                        const { data } = await axios.get(`https://api.ikyyxd.my.id/download/tiktokv3?url=${url}`);
                        if (!data.status) throw new Error("Gagal mengambil data V5.");
                        
                        const res = data.result;
                        const cap = `<blockquote>🎵 <b>TIKTOK (V5)</b>\n\n👤 <b>Author:</b> ${res.creator.nickname}\n📝 <b>Caption:</b> ${res.caption || "-"}\n👁️ <b>Views:</b> ${res.stats.views}\n❤️ <b>Likes:</b> ${res.stats.likes}\n\n${config.watermark}</blockquote>`;
                        
                        await message.delete();
                        if (res.download?.nowm) await client.sendMessage(message.chatId, { file: res.download.nowm, message: cap, parseMode: "html" });
                        if (res.download?.audio) await client.sendMessage(message.chatId, { file: res.download.audio, message: "🎵 Audio Version" });
                    } 
                    
                    // ------------------------------------------
                    // LOGIKA KHUSUS V6 (HD Video)
                    // ------------------------------------------
                    else if (version === "v6") {
                        const { data } = await axios.get(`https://api.ikyyxd.my.id/download/tiktokv4?url=${url}`);
                        if (!data.status) throw new Error("Gagal mengambil data V6.");
                        
                        const res = data.result;
                        const cap = `<blockquote>🎵 <b>TIKTOK HD (V6)</b>\n\n👤 <b>Author:</b> ${res.author.nickname}\n⏱️ <b>Durasi:</b> ${res.duration}s\n📦 <b>Size:</b> ${res.quality.size}\n\n${config.watermark}</blockquote>`;
                        
                        await message.delete();
                        await client.sendMessage(message.chatId, { file: res.media.nowm, message: cap, parseMode: "html" });
                    }

                } catch (e) {
                    await message.edit({ text: `<b>[!] TikTok Download Gagal:</b>\nCoba server versi lain.\nError: <code>${e.message}</code>`, parseMode: "html" });
                }
            }


            // ==========================================
            // 3. FITUR SPOTIFY PLAY
            // ==========================================
            if (cmd === "spotify") {
                const query = args.join(" ");
                if (!query) return await message.edit({ text: `<b>[!] Format:</b> <code>${config.prefix}spotify [judul lagu]</code>`, parseMode: "html" });

                await message.edit({ text: `<code>⏳ Mencari lagu "${query}" di Spotify...</code>`, parseMode: "html" });

                try {
                    const { data } = await axios.get(`https://api.ikyyxd.my.id/search/spotifyplay?query=${encodeURIComponent(query)}`);
                    if (!data.status || !data.result) throw new Error("Lagu tidak ditemukan.");

                    const s = data.result;
                    const cap = `<blockquote>🎵 <b>SPOTIFY PLAY</b>\n\n🎶 <b>Title:</b> ${s.title}\n👤 <b>Artist:</b> ${s.artist}\n💿 <b>Album:</b> ${s.album}\n⏱ <b>Duration:</b> ${s.duration}\n\n${config.watermark}</blockquote>`;

                    await message.delete();
                    if (s.download) {
                        await client.sendMessage(message.chatId, { file: s.download, message: cap, parseMode: "html" });
                    } else {
                        await client.sendMessage(message.chatId, { message: cap, parseMode: "html" });
                    }
                } catch (e) {
                    await message.edit({ text: `<b>[!] Gagal:</b> ${e.message}`, parseMode: "html" });
                }
            }

            // ==========================================
            // 4. FITUR CAPCUT DOWNLOADER
            // ==========================================
            if (cmd === "capcut") {
                const url = args[0];
                if (!url) return await message.edit({ text: `<b>[!] Format:</b> <code>${config.prefix}capcut [link]</code>`, parseMode: "html" });

                await message.edit({ text: `<code>⏳ Mengambil data Capcut...</code>`, parseMode: "html" });

                try {
                    const { data } = await axios.get(`https://api.ikyyxd.my.id/download/capcut?url=${encodeURIComponent(url)}`);
                    if (!data.status) throw new Error("Gagal parsing link.");

                    const cap = `<blockquote>🎬 <b>CAPCUT DOWNLOADER</b>\n\n📌 <b>Title:</b> ${data.meta.title}\n👤 <b>Author:</b> ${data.meta.author}\n\n${config.watermark}</blockquote>`;
                    
                    await message.delete();
                    await client.sendMessage(message.chatId, { file: data.media.video, message: cap, parseMode: "html" });
                } catch (e) {
                    await message.edit({ text: `<b>[!] Gagal mendownload video Capcut.</b>`, parseMode: "html" });
                }
            }

            // ==========================================
            // 5. FITUR IG STALK
            // ==========================================
            if (cmd === "igstalk" || cmd === "stalkig") {
                const target = args[0];
                if (!target) return await message.edit({ text: `<b>[!] Format:</b> <code>${config.prefix}igstalk [username]</code>`, parseMode: "html" });

                await message.edit({ text: `<code>⏳ Mengumpulkan data @${target}...</code>`, parseMode: "html" });

                try {
                    const { data } = await axios.get(`https://api.ikyyxd.my.id/stalk/ig?username=${target}`);
                    if (!data.status) throw new Error("Username tidak ditemukan.");

                    const res = data.result;
                    const cap = `<blockquote>📸 <b>IG STALKER - DILZXMD</b>\n\n👤 <b>Nama:</b> ${res.fullname.toUpperCase()}\n🔗 <b>Username:</b> @${res.username}\n📝 <b>Bio:</b> ${res.biography || '-'}\n\n👥 <b>Followers:</b> ${res.followers}\n👤 <b>Following:</b> ${res.following}\n📸 <b>Post:</b> ${res.posts}\n\n🔒 <b>Private:</b> ${res.is_private ? 'Ya' : 'Tidak'}\n✅ <b>Verified:</b> ${res.is_verified ? 'Ya' : 'Tidak'}</blockquote>`;

                    await message.delete();
                    await client.sendMessage(message.chatId, { file: res.profile_pic, message: cap, parseMode: "html" });
                } catch (e) {
                    await message.edit({ text: `<b>[!] Gagal:</b> Pastikan username IG valid.`, parseMode: "html" });
                }
            }

            // ==========================================
            // 6. FITUR PINTEREST (PINDL) & YT SHORTS
            // ==========================================
            if (cmd === "pindl" || cmd === "ytshorts") {
                const url = args[0];
                if (!url) return await message.edit({ text: `<b>[!] Format:</b> <code>${config.prefix}${cmd} [link]</code>`, parseMode: "html" });

                await message.edit({ text: `<code>⏳ Mengambil media...</code>`, parseMode: "html" });

                try {
                    let apiUrl = cmd === "pindl" 
                        ? `https://api.ikyyxd.my.id/download/pindl?url=${encodeURIComponent(url)}`
                        : `https://api.ikyyxd.my.id/download/yt-shorts?url=${encodeURIComponent(url)}`;
                    
                    const { data } = await axios.get(apiUrl);
                    if (!data.status) throw new Error("Media tidak ditemukan.");

                    const res = cmd === "pindl" ? data.result.best.url : data.result.media.video;
                    const titleStr = cmd === "pindl" ? "PINTEREST DOWNLOADER" : "YOUTUBE SHORTS";
                    const cap = `<blockquote>📌 <b>${titleStr}</b>\n${config.watermark}</blockquote>`;

                    await message.delete();
                    await client.sendMessage(message.chatId, { file: res, message: cap, parseMode: "html" });
                } catch (e) {
                    await message.edit({ text: `<b>[!] Error memproses link.</b>`, parseMode: "html" });
                }
            }

                      // --- FITUR DATABASE CATATAN (NOTES) ---
            if (["addnote", "addcatatan", "addteks"].includes(cmd)) {
                const noteName = args[0];
                const reply = await message.getReplyMessage();
                
                if (!noteName) return await message.edit({ text: "[!] Format Salah.\nGunakan: " + config.prefix + cmd + " [nama_catatan] sambil me-reply pesan." });
                if (!reply) return await message.edit({ text: "[!] Gagal: Reply pesan teks yang ingin disimpan ke database!" });

                // Simpan teks dari pesan yang di-reply ke database
                db.notes[noteName] = reply.text || "";
                saveDB();
                
                await message.edit({ text: `[+] Berhasil menyimpan catatan.\nNama: [ ${noteName} ]\n\nKetik ${config.prefix}get ${noteName} untuk memanggil catatan ini.` });
            }

                  // ==========================================
            // FITUR MEMANGGIL CATATAN (GET) - FIXED
            // ==========================================
            if (cmd === "get") {
                const noteName = args[0];
                if (!noteName) return await message.edit({ text: `<b>[!]</b> Gunakan: <code>${config.prefix}get [nama_catatan]</code>`, parseMode: "html" });
                
                // Pastikan object db.notes ada dan isinya ketemu
                if (db.notes && db.notes[noteName]) {
                    await message.delete();
                    
                    // FIXED: Menggunakan 'message' bukan 'text' untuk sendMessage di GramJS
                    await client.sendMessage(message.chatId, { 
                        message: db.notes[noteName], 
                        parseMode: "html" 
                    });
                } else {
                    await message.edit({ text: `<b>[!] Data Not Found:</b> Catatan <code>${noteName}</code> tidak ditemukan dalam database!`, parseMode: "html" });
                }
            }


            if (cmd === "listnote") {
                const notesList = Object.keys(db.notes);
                if (notesList.length === 0) return await message.edit({ text: "[!] Database Catatan masih kosong." });
                
                let listTxt = "┏━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n┃ [ DATABASE CATATAN LOKAL ]\n┗━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n";
                notesList.forEach((note, index) => {
                    listTxt += `  ┣ ${index + 1}. <code>${note}</code>\n`;
                });
                listTxt += `━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\nGunakan ${config.prefix}get [nama] untuk membaca.`;
                
                await message.edit({ text: listTxt, parseMode: "html" });
            }

            // --- FITUR SPAM TEXT ---
            if (cmd === "spam") {
                const reply = await message.getReplyMessage();
                if (!reply) return await message.edit({ text: "[!] Silahkan reply pesan yang ingin di-spam." });
                
                let count = parseInt(args[0]);
                if (!count || isNaN(count)) {
                    return await message.edit({ text: `[!] Format Salah.\nGunakan: ${config.prefix}spam [jumlah]\nContoh: ${config.prefix}spam 5` });
                }
                
                // Limit maksimal 10 sesuai permintaan
                if (count > 10) count = 10;
                
                await message.edit({ text: `[~] System Executing: Memulai spam ${count} kali...` });
                await message.delete(); // Menghapus pesan command lu biar rapi
                
                for (let i = 0; i < count; i++) {
                    try {
                        await client.sendMessage(message.chatId, { message: reply.text || "" });
                        await new Promise(r => setTimeout(r, 400)); // Jeda 0.4 detik antar pesan biar bot lu ga kena limit Telegram
                    } catch (e) {
                        // Abaikan jika terjadi error pengiriman
                    }
                }
            }
            
            const pinMemory = {}; // Menyimpan sesi pencarian Pinterest
            // ==========================================
            // 9. FITUR PINTEREST IMAGE SEARCH (FIXED MEDIA INVALID)
            // ==========================================
            if (cmd === "pin") {
                const query = args.join(" ");

                if (!query) {
                    const helpTxt = `<blockquote><b>PINTEREST SEARCH</b>\n\nFormat: <code>${config.prefix}pin [kata kunci]</code>\nContoh: <code>${config.prefix}pin anime aesthetic</code>\n\nUntuk lanjut ke gambar berikutnya, ketik: <code>${config.prefix}pin next</code></blockquote>`;
                    return await message.edit({ text: helpTxt, parseMode: "html" });
                }

                // Logika Next (Mengambil 10 gambar berikutnya)
                if (query.toLowerCase() === "next") {
                    const data = pinMemory[chatId];
                    if (!data) return await message.edit({ text: "<b>[!]</b> Tidak ada sesi pencarian Pinterest aktif di chat ini.", parseMode: "html" });

                    const start = data.index;
                    const end = start + 10;
                    const slice = data.results.slice(start, end);

                    if (!slice.length) {
                        delete pinMemory[chatId]; 
                        return await message.edit({ text: "<b>[!]</b> Gambar sudah habis.", parseMode: "html" });
                    }

                    await message.edit({ text: "<code>[~] Mengunduh & menyiapkan 10 gambar berikutnya...</code>", parseMode: "html" });

                    try {
                        // Unduh gambar jadi buffer dulu biar GramJS ga error (Media_Invalid)
                        const buffers = [];
                        for (const item of slice) {
                            try {
                                const res = await axios.get(item.image_url, { responseType: 'arraybuffer' });
                                const buffer = Buffer.from(res.data);
                                buffer.name = 'image.jpg'; // Nge-trick GramJS biar tau ini file gambar
                                buffers.push(buffer);
                            } catch (e) {
                                // Skip kalau ada 1 gambar yang gagal diunduh
                            }
                        }

                        if (buffers.length === 0) throw new Error("Gagal mengunduh semua gambar.");

                        const cap = `<blockquote><b>PINTEREST SEARCH</b>\n\nPage: ${Math.floor(start/10) + 1}\nQuery: ${data.query}\nKetik <code>${config.prefix}pin next</code> untuk lanjut.\n\n${config.watermark}</blockquote>`;
                        
                        await client.sendMessage(message.chatId, {
                            file: buffers,
                            message: cap,
                            parseMode: "html"
                        });
                        
                        await message.delete(); 
                        data.index += 10;
                    } catch (e) {
                        await message.edit({ text: `<b>[!] Error kirim gambar:</b>\n<code>${e.message}</code>`, parseMode: "html" });
                    }
                    return;
                }

                // Logika Pencarian Baru
                await message.edit({ text: `<code>[~] Mencari & Mengunduh gambar "${query}" di Pinterest...</code>`, parseMode: "html" });

                try {
                    const { data: apiData } = await axios.get("https://api.siputzx.my.id/api/s/pinterest", {
                        params: { query, type: "image" }
                    });

                    if (!apiData?.data?.length) {
                        return await message.edit({ text: "<b>[!]</b> Gambar tidak ditemukan.", parseMode: "html" });
                    }

                    const results = apiData.data.filter(v => v.image_url);
                    
                    pinMemory[chatId] = {
                        query: query,
                        results: results,
                        index: 0
                    };

                    const start = 0;
                    const end = 10;
                    const slice = results.slice(start, end);
                    
                    // Unduh gambar jadi buffer
                    const buffers = [];
                    for (const item of slice) {
                        try {
                            const res = await axios.get(item.image_url, { responseType: 'arraybuffer' });
                            const buffer = Buffer.from(res.data);
                            buffer.name = 'image.jpg'; 
                            buffers.push(buffer);
                        } catch (e) {
                            // Skip
                        }
                    }

                    if (buffers.length === 0) throw new Error("Gagal mengunduh semua gambar.");

                    const cap = `<blockquote><b>PINTEREST SEARCH</b>\n\nPage: 1\nQuery: ${query}\nKetik <code>${config.prefix}pin next</code> untuk 10 gambar selanjutnya.\n\n${config.watermark}</blockquote>`;

                    await client.sendMessage(message.chatId, {
                        file: buffers, 
                        message: cap,
                        parseMode: "html"
                    });

                    await message.delete(); 
                    pinMemory[chatId].index += 10;

                } catch (err) {
                    await message.edit({ text: `<b>[!] Error:</b> Gagal mengeksekusi.\n<code>${err.message}</code>`, parseMode: "html" });
                }
            }



            // --- BROADCAST ENGINE (GB, CH, PRIV, SEMUA) ---
            if (cmd === "bcfd" || cmd === "cfd") {
                const reply = await message.getReplyMessage();
                if (!reply) return await message.edit({ text: "[!] Silahkan reply pesan yang akan dibroadcast." });
                
                const target = args[0] ? args[0].toLowerCase() : "semua";
                const validTargets = ["gb", "ch", "priv", "semua"];
                
                if (!validTargets.includes(target)) {
                    return await message.edit({ text: `[!] Target tidak valid.\nGunakan: ${config.prefix}${cmd} [gb/ch/priv/semua]` });
                }

                await message.edit({ text: `[~] Memproses Broadcast Massal ke target: ${target.toUpperCase()}...` });
                
                let successCount = 0;
                const dialogs = await client.getDialogs();
                
                for (const d of dialogs) {
                    const isGroup = d.isGroup;
                    const isChannel = d.isChannel && !d.isGroup;
                    const isPrivate = d.isUser && !d.isBot;

                    let shouldSend = false;
                    if (target === "gb" && isGroup) shouldSend = true;
                    if (target === "ch" && isChannel) shouldSend = true;
                    if (target === "priv" && isPrivate) shouldSend = true;
                    if (target === "semua" && (isGroup || isChannel || isPrivate)) shouldSend = true;

                    // Lewati jika obrolan masuk blacklist
                    if (shouldSend && !db.blacklist.includes(d.id.toString())) {
                        try {
                            if (cmd === "bcfd") {
                                await client.forwardMessages(d.id, { messages: reply.id, fromPeer: message.chatId });
                            } else {
                                // CFD = Append Watermark
                                let finalMsg = reply.text ? `${reply.text}\n\n${config.watermark}` : config.watermark;
                                await client.sendMessage(d.id, { message: finalMsg, file: reply.media, parseMode: "html" });
                            }
                            successCount++; 
                            await new Promise(r => setTimeout(r, 600));
                        } catch (e) {}
                    }
                }
                await message.edit({ text: `[+] Broadcast Selesai.\nTarget: ${target.toUpperCase()}\nTerkirim: ${successCount} obrolan.` });
            }



            // --- CREATE PANEL ---
if (cmd === "addgb") {
    if (senderId !== config.ownerId) return;
    forceJoinGb.status = true;
    forceJoinGb.chatId = message.chatId.toString();
    
    await message.edit({ 
        text: `<b>FORCE JOIN AKTIF</b>\n\nID Grup ini berhasil didaftarkan.\nSemua member yang chat di sini otomatis terdaftar sebagai <b>RESELLER</b>, dan Admin menjadi <b>PT</b>.`, 
        parseMode: "html" 
    });
}

if (cmd === "delgb") {
    if (senderId !== config.ownerId) return;
    forceJoinGb.status = false;
    forceJoinGb.chatId = null;
    await message.edit({ 
        text: "<b>FORCE JOIN MATI</b>\n\nSistem auto-registrasi grup dinonaktifkan.", 
        parseMode: "html" 
    });
}


const gbMatch = cmd.match(/^([1-9]|10)gb$/);
if (gbMatch || cmd === "unli" || cmd === "cadp") {
    const myLevel = getLevel(senderId);
    const isCadp = cmd === "cadp";
    
    let botMsg = await client.sendMessage(message.chatId, { message: "[ + ] Await......", parseMode: "html", linkPreview: false });

    // --- CEK ROLE ---
    if (isCadp && myLevel < 2) {
        return await botMsg.edit({ 
            text: "<b>AKSES DITOLAK:</b> Fitur <code>cadp</code> minimal rank <b>PREMIUM</b>.", 
            parseMode: "html" 
        });
    }
    if (!isCadp && myLevel < 1) {
        return await botMsg.edit({ 
            text: "<b>AKSES DITOLAK:</b> Lu minimal harus rank <b>RESELLER</b> untuk buat panel.", 
            parseMode: "html" 
        });
    }

    // --- CEK FORCE JOIN ---
        // --- CEK FORCE JOIN ---
    if (forceJoinGb.status && senderId !== config.ownerId) {
        try {
            await client.invoke(
                new Api.channels.GetParticipant({
                    channel: forceJoinGb.chatId,
                    participant: senderId
                })
            );
        } catch (e) {
            return await botMsg.edit({ 
                text: `<b>AKSES DITOLAK</b>\n\nMaaf, lu belum terdaftar sebagai member di grup official kami. Silakan hubungi admin untuk verifikasi.`, 
                parseMode: "html" 
            });
        }
    }


    const name = args[0];
    const targetId = args[1];
    
    if (!name || !targetId) {
        return await botMsg.edit({ 
            text: `<b>[!] FORMAT INVALID</b>\nGunakan: <code>${config.prefix}${cmd} [username] [id_pembeli]</code>`, 
            parseMode: "html" 
        });
    }


                await botMsg.edit({ text: `[~] System Executing: Creating ${cmd.toUpperCase()} Server for ${name}...` });
                
                let ramLimit = gbMatch ? parseInt(gbMatch[1]) * 1024 : 0;
                let isAdmin = cmd === "cadp";
                const pass = makePass(name);
                
                const ptero = await createPtero(ramLimit, name, pass, isAdmin);

                if (!ptero.success) {
                    return await botMsg.edit({ text: `[!] API FATAL ERROR:\n${ptero.msg}` });
                }

                const resMsg = `<b>SERVER PANEL BERHASIL DIBUAT</b>
    
<b>AKSES LOGIN</b>
<b>Username :</b> <code>${name}</code>
<b>Password :</b> <code>${pass}</code>
<b>Link Login :</b> <a href="${config.pteroUrl}">${new URL(config.pteroUrl).hostname}</a>

<b>INFORMASI LAYANAN</b>
<b>Plan :</b> <code>${cmd.toUpperCase()}</code>
<b>Status :</b> <code>Online & Active</code>
<b>Type :</b> <code>${isAdmin ? "Root Administrator" : "Premium User"}</code>

<b>PERATURAN PENGGUNAAN</b>
1. Dilarang keras menggunakan script DDoS / Phising.
2. Dilarang melakukan aktifitas Crypto Mining.
3. Over-usage CPU terus menerus akan tersuspend otomatis.
<b>Catatan:</b> Melanggar aturan akan berakibat <b>Banned Permanen</b> tanpa pengembalian dana.`;


                await botMsg.edit({ text: `[+] Eksekusi Sukses. Mengirim data kredensial ke ID ${targetId}...` });
                
                try {
                    await client.sendFile(targetId, {
    file: "ori.jpg",
    caption: resMsg,
    parseMode: "html",
    forceDocument: false,
    linkPreview: false
});

                } catch (e) {
                    await client.sendMessage(message.chatId, { message: "[-] Gagal mengirim ke target. Teruskan data ini manual:\n" + resMsg, parseMode: "html", linkPreview: false });
                }
            }

            // --- GROUP SECURITY CONTROLLER ---
            if (["antilink", "antitoxic", "antimedia", "antisticker", "antispam", "welcome"].includes(cmd)) {
                if (!isGroup) return await message.edit({ text: "[!] Command Ditolak: Fitur khusus Grup." });
                
                const stateArg = args[0] ? args[0].toLowerCase() : null;
                if (stateArg !== "on" && stateArg !== "off") {
                    return await message.edit({ text: `[!] Format Invalid: Gunakan ${config.prefix}${cmd} on atau off` });
                }

                const state = stateArg === "on";
                initGroup(chatId);
                db.groups[chatId][cmd] = state;
                saveDB();
                
                await message.edit({ text: `[+] SYSTEM UPDATE: Fitur ${cmd.toUpperCase()} disetel ke ${state ? "ON" : "OFF"}` });
            }
            
                        // ==========================================
            // 7. FITUR AI IMAGE (HITAM, HIJAB, ANIME)
            // ==========================================
            if (["jadihitam", "jadihijab", "jadianime"].includes(cmd)) {
                const reply = await message.getReplyMessage();
                if (!reply || !reply.photo) return await message.edit({ text: "<b>[!] Gagal:</b> Silakan reply ke sebuah foto!", parseMode: "html" });

                await message.edit({ text: `<code>⏳ Processing AI Image (${cmd})...</code>`, parseMode: "html" });
                
                try {
                    // 1. Download foto dari chat
                    const buffer = await client.downloadMedia(reply);
                    
                    // 2. Upload otomatis ke Telegraph untuk dapat URL Publik
                    const FormData = require('form-data');
                    const form = new FormData();
                    form.append("file", buffer, { filename: "image.jpg" });
                    
                    const upRes = await axios.post("https://telegra.ph/upload", form, { headers: form.getHeaders() });
                    const fileUrl = "https://telegra.ph" + upRes.data[0].src;

                    // 3. Set Prompt berdasarkan command
                    let prompt = "";
                    if (cmd === "jadihitam") prompt = "ubahkan kulit nya menjadi hitam";
                    if (cmd === "jadihijab") prompt = "ubahkan foto tersebut menjadi hijab";
                    if (cmd === "jadianime") prompt = "ubahkan foto tersebut menjadi anime style";

                    // 4. Kirim ke API Ikyy
                    const { data } = await axios.get("https://api.ikyyxd.my.id/edit/nanobananav3", {
                        params: { prompt, url: fileUrl }
                    });

                    if (!data.status) throw new Error("Server API gagal memproses gambar.");

                    const cap = `<blockquote>✅ <b>Berhasil ${cmd}</b>\n© DilzxMd System</blockquote>`;
                    
                    await message.delete();
                    await client.sendMessage(message.chatId, { 
                        file: data.result.result_url, 
                        message: cap, 
                        parseMode: "html", 
                        replyTo: message.replyToMsgId 
                    });
                    
                } catch (e) {
                    await message.edit({ text: `<b>[!] Error:</b> Terjadi kesalahan saat memproses gambar.\n<code>${e.message}</code>`, parseMode: "html" });
                }
            }

            // ==========================================
            // 8. FITUR FIX ERROR CODE
            // ==========================================
            if (cmd === "fixerror") {
                const reply = await message.getReplyMessage();
                if (!reply) return await message.edit({ text: "<b>[!] Gagal:</b> Reply ke kode teks atau file dokumen (.js)", parseMode: "html" });

                await message.edit({ text: "<code>🧠 Menganalisa & memperbaiki kode...</code>", parseMode: "html" });
                let codeText = "";
                let lang = "javascript";

                try {
                    // Cek apakah dia teks biasa atau dokumen
                    if (reply.text) {
                        codeText = reply.text;
                    } else if (reply.document) {
                        const buffer = await client.downloadMedia(reply);
                        codeText = buffer.toString("utf8");
                        // Ambil ekstensi asli dari nama file
                        const fileName = reply.document.attributes.find(a => a.className === 'DocumentAttributeFilename')?.fileName;
                        if (fileName) lang = fileName.split(".").pop();
                    }

                    if (!codeText) throw new Error("Tidak ada kode yang ditemukan.");
                    if (codeText.length > 5000) throw new Error("Kode terlalu panjang (Maks 5000 karakter).");

                    const promptText = `apa yang salah pada kode berikut?\n${codeText}\ntolong perbaiki tanpa ada penjelasan`;

                    const { data } = await axios.get("https://api.ikyyxd.my.id/tools/fixerror", {
                        params: { code: promptText, lang: "javascript" }
                    });

                    if (!data?.status || !data?.result?.fixed) throw new Error("Gagal memperbaiki kode.");

                    const fixed = data.result.fixed;

                    // Kalau hasil fix pendek, kirim sebagai teks langsung
                    if (fixed.length < 4000) {
                        await message.delete();
                        await client.sendMessage(message.chatId, { 
                            text: `<blockquote>✅ <b>Fixed Code (${lang})</b></blockquote>\n<code>${fixed}</code>`, 
                            parseMode: "html",
                            replyTo: message.replyToMsgId
                        });
                    } else {
                        // Kalau kepanjangan, simpan sebagai file dan kirim
                        const filePath = path.join(__dirname, `fixed_${Date.now()}.${lang}`);
                        fs.writeFileSync(filePath, fixed);

                        await message.delete();
                        await client.sendMessage(message.chatId, { 
                            file: filePath, 
                            message: `<blockquote>✅ <b>Fixed Code</b></blockquote>`, 
                            parseMode: "html",
                            replyTo: message.replyToMsgId
                        });

                        // Hapus file setelah terkirim biar server lu ga penuh
                        fs.unlinkSync(filePath);
                    }

                } catch (e) {
                    await message.edit({ text: `<b>[!] Error:</b> ${e.message}`, parseMode: "html" });
                }
            }


            // --- DATABASE BACKUP & RESTORE ---
            if (cmd === "backupdb") {
                await message.edit({ text: "[~] Ngapain" });
            }
            
            if (cmd === "restore") {
                const rpl = await message.getReplyMessage();
                if (!rpl || !rpl.document) return await message.edit({ text: "[!] Harap reply file database.json yang sah." });
                
                await message.edit({ text: "[~] Restoring Database..." });
                const buffer = await client.downloadMedia(rpl);
                fs.writeFileSync(dbFile, buffer);
                
                await message.edit({ text: "[+] RESTORE SUKSES.\nSystem otomatis melakukan restart..." });
                process.exit(0);
            }
            if (cmd === "info" || cmd === "id") {
    let targetUser;
    try {
        const args = text.split(" ");
        // Logika Reply, Tag, atau Diri Sendiri
        if (message.replyTo) {
            const reply = await message.getReplyMessage();
            targetUser = await client.getEntity(reply.senderId);
        } else if (args[1] && args[1].startsWith("@")) {
            targetUser = await client.getEntity(args[1]);
        } else {
            targetUser = await client.getEntity(message.senderId);
        }

        const userId = targetUser.id.toString();
        const username = targetUser.username || "-";
        const firstName = targetUser.firstName || "User";
        const lastName = targetUser.lastName || "-";
        const dcId = user?.dcId ?? 1;
        
        // Cek Status Admin (Hanya jalan di Group)
        let statusGrub = "member";
        try {
            const p = await client.getPermissions(message.peerId, targetUser.id);
            if (p && (p.isCreator || p.isAdmin)) statusGrub = "admin";
        } catch (e) { statusGrub = "member"; }

        const userLink = `tg://user?id=${userId}`;

        const txtInfo = `
<b>User Info</b>
<b>ID</b>: <code>${userId}</code>
<b>Username</b>: @${username}
<b>FisrtName</b>: ${firstName}
<b>LastName</b>: ${lastName}
<b>UserLink</b>: <a href="${userLink}">Link</a>
<b>Status</b>: <code>${statusGrub}</code>
`;

        await client.sendMessage(message.peerId, {
            message: txtInfo,
            parseMode: "html",
            replyTo: message.id
        });
    } catch (e) {
        await client.sendMessage(message.peerId, { message: "User tidak ditemukan." });
    }
}
if (cmd === "cekid") {
    try {
        const user = await client.getEntity(message.senderId);
        const fullName = `${user.firstName || ''} ${user.lastName || ''}`.trim();
        const username = user.username ? `@${user.username}` : '-';
        const userId = user.id.toString();
        const today = new Date().toISOString().split('T')[0];
        

        // Create Canvas
        const canvas = createCanvas(800, 450);
        const ctx = canvas.getContext('2d');

        const gradient = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
        gradient.addColorStop(0, '#0a4f44');
        gradient.addColorStop(1, '#128C7E');
        ctx.fillStyle = gradient;
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        ctx.fillStyle = 'rgba(255, 255, 255, 0.9)';
        ctx.roundRect(40, 40, canvas.width - 80, canvas.height - 80, 20);
        ctx.fill();

        ctx.fillStyle = '#0a4f44';
        ctx.font = 'bold 32px Arial';
        ctx.textAlign = 'center';
        ctx.fillText('ID CARD TELEGRAM', canvas.width / 2, 80);

        ctx.strokeStyle = '#0a4f44';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(50, 100);
        ctx.lineTo(canvas.width - 50, 100);
        ctx.stroke();

        // Ambil Foto Profil (Jika ada)
        try {
            const photoBuffer = await client.downloadProfilePhoto(user.id);
            if (photoBuffer) {
                const avatar = await loadImage(photoBuffer);
                ctx.save();
                ctx.beginPath();
                ctx.arc(150, 220, 70, 0, Math.PI * 2, true);
                ctx.closePath();
                ctx.clip();
                ctx.drawImage(avatar, 80, 150, 140, 140);
                ctx.restore();
            }
        } catch (e) {
            ctx.fillStyle = '#ccc';
            ctx.beginPath();
            ctx.arc(150, 220, 70, 0, Math.PI * 2, true);
            ctx.fill();
        }

        ctx.textAlign = 'left';
        ctx.fillStyle = '#333';
        ctx.font = 'bold 24px Arial';
        ctx.fillText('Informasi Pengguna:', 280, 150);
        
        ctx.font = '20px Arial';
        ctx.fillText(`Nama: ${fullName}`, 280, 190);
        ctx.fillText(`User ID: ${userId}`, 280, 220);
        ctx.fillText(`Username: ${username}`, 280, 250);
        ctx.fillText(`Tanggal: ${today}`, 280, 280);
        ctx.fillText(`DC ID: ${dcId}`, 280, 310);

        ctx.textAlign = 'center';
        ctx.font = 'italic 16px Arial';
        ctx.fillStyle = '#666';
        ctx.fillText(`ID Card by Dilzx Md - @Dilzxxyv`, canvas.width / 2, canvas.height - 50);

  //      const buffer = canvas.toBuffer('image/png');
        
        const caption = `
👤 <b>Nama</b>     : ${fullName}
🆔️ <b>User ID</b>   : <code>${userId}</code>
🌐 <b>Username</b>: ${username}
   `;

        const buffer = canvas.toBuffer('image/png');

const { CustomFile } = require("telegram/client/uploads");

// Bungkus buffer agar punya properti file gambar
const toSend = new CustomFile("idcard.png", buffer.length, "", buffer);

await client.sendFile(message.peerId, {
    file: toSend,
    forceDocument: false,
    caption: caption,
    parseMode: "html",
    replyTo: message.id
});

    } catch (err) {
        console.log(err);
    }
}
// --- BACA DATABASE ROLE MANAGER (users.json) ---
if (["addpt", "addprem", "address", "delrole"].includes(cmd)) {
    const myLevel = getLevel(senderId);
    let targetId = args[0];
    const reply = await message.getReplyMessage();
    if (reply) targetId = reply.senderId.toString();

    if (!targetId) return await message.edit({ text: "<b>[!]</b> Reply orangnya atau masukkan ID!" });

    const db = getDb();

    // LOGIKA PEMBATAS HIRARKI
    if (cmd === "addpt") {
        if (myLevel < 4) return await message.edit({ text: "❌ Cuma Owner Utama yang bisa add PT!" });
        db[targetId] = { role: "pt" };
    } 
    else if (cmd === "addprem") {
        if (myLevel < 3) return await message.edit({ text: "❌ Minimal PT untuk add Premium!" });
        db[targetId] = { role: "premium" };
    } 
    else if (cmd === "address") {
        if (myLevel < 2) return await message.edit({ text: "❌ Minimal Premium untuk add Reseller!" });
        db[targetId] = { role: "ress" };
    } 
    else if (cmd === "delrole") {
        if (myLevel < 3) return await message.edit({ text: "❌ Minimal PT untuk hapus role!" });
        delete db[targetId];
    }

    saveDb(db);
    await message.edit({ 
        text: `<blockquote>✅ <b>SUCCESS UPDATED</b>\n\n🆔 <b>ID</b> : <code>${targetId}</code>\n🎭 <b>Role</b> : <code>${cmd.replace('add', '').toUpperCase()}</code></blockquote>`,
        parseMode: "html"
    });
}

// ==========================================
// FITUR TRX PROSES (GRAMJS VERSION)
// ==========================================
if (cmd === "proses") {
    // Hanya owner yang bisa eksekusi
    if (senderId !== config.ownerId) return;

    const fullText = args.join(" ");
    const data = fullText.split("|");

    if (data.length < 3) {
        return await message.edit({ 
            text: `<b>❌ Format Salah</b>\nGunakan: <code>${config.prefix}proses barang|harga|testi_ke</code>`,
            parseMode: "html" 
        });
    }

    const [barang, harga, testi] = data.map(d => d.trim());

    // Setup Waktu Real-time
    const now = new Date();
    const tanggal = now.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
    const waktu = now.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) + " WIB";

    const caption = `<blockquote><b>TRX IN PROGRESS BY DILZX</b>\n\n` +
                  `📦 <b>Barang</b> : ${barang}\n` +
                  `💰 <b>Harga</b> : ${harga}\n` +
                  `📅 <b>Tanggal</b> : ${tanggal}\n` +
                  `⏰ <b>Waktu</b> : ${waktu}\n` +
                  `👤 <b>Pembeli</b> : ${testi}\n` +
                  `📍 <b>Status</b> : <b>🕒 ON PROCESS</b>\n\n` +
                  `<i>Pesanan sedang diproses, mohon tunggu sebentar 🙏</i>\n` +
                  `<i>Hubungi @dilzxxyv untuk update berkala.</i>\n\n` +
                  `${config.watermark}</blockquote>`;

    const reply = await message.getReplyMessage();

    try {
        if (reply && reply.media) {
            // Hapus pesan command lu biar chat rapi
            await message.delete(); 
            await client.sendMessage(message.chatId, {
                message: caption,
                file: reply.media,
                parseMode: "html",
                replyTo: reply.id
            });
        } else {
            // Edit pesan command jadi status proses
            await message.edit({ 
                text: caption, 
                parseMode: "html" 
            });
        }
    } catch (e) {
        await message.edit({ text: `<b>[!] Gagal memproses TRX:</b> ${e.message}`, parseMode: "html" });
    }
}
// ==========================================
// FITUR TRX DONE (CONVERTED TO GRAMJS)
// ==========================================
if (cmd === "done") {
    // Lu harus owner ubot buat pake ini
    if (senderId !== config.ownerId) return;

    const fullText = args.join(" ");
    const data = fullText.split("|");

    if (data.length < 4) {
        return await message.edit({ 
            text: `<b>❌ Format Salah</b>\nGunakan: <code>${config.prefix}done barang|harga|testi_ke|metode</code>`,
            parseMode: "html" 
        });
    }

    // Ambil data & bersihkan spasi
    const [barang, harga, testi, metode] = data.map(d => d.trim());

    // Setup Waktu (Tanpa library moment biar ringan)
    const now = new Date();
    const tanggal = now.toLocaleDateString('id-ID', { day: 'numeric', month: 'long', year: 'numeric' });
    const waktu = now.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' }) + " WIB";

    const caption = `<blockquote><b>TRX DONE BY DILZX</b>\n\n` +
                  `📦 <b>Barang</b> : ${barang}\n` +
                  `💰 <b>Harga</b> : ${harga}\n` +
                  `📅 <b>Tanggal</b> : ${tanggal}\n` +
                  `⏰ <b>Waktu</b> : ${waktu}\n` +
                  `👤 <b>Testi Ke</b> : ${testi}\n` +
                  `💳 <b>Metode</b> : ${metode}\n` +
                  `📍 <b>Status</b> : <b>DONE / SELESAI</b>\n\n` +
                  `<i>Terima kasih telah bertransaksi 🙏</i>\n` +
                  `<i>Jika ada kendala, silakan hubungi @dilzxxyv</i>\n\n` +
                  `${config.watermark}</blockquote>`;

    const reply = await message.getReplyMessage();

    try {
        if (reply && reply.media) {
            // JIKA REPLY MEDIA (FOTO/VIDEO) -> KIRIM SEBAGAI CAPTION
            await message.delete(); // Hapus command ".done" lu biar rapi
            await client.sendMessage(message.chatId, {
                message: caption,
                file: reply.media,
                parseMode: "html",
                replyTo: reply.id
            });
        } else {
            // JIKA TIDAK REPLY -> KIRIM TEKS BIASA
            await message.edit({ 
                text: caption, 
                parseMode: "html" 
            });
        }
    } catch (e) {
        await message.edit({ text: `<b>[!] Gagal mengirim TRX:</b> ${e.message}`, parseMode: "html" });
    }
}

// ==========================================
// FITUR AFK SYSTEM
// ==========================================
if (cmd === "afk") {
    if (senderId !== config.ownerId) return;
    const alasan = args.join(" ") || "Tanpa alasan";
    afkStatus = { isAfk: true, reason: alasan, time: Date.now() };
    
    await message.edit({ text: `<blockquote>💤 <b>SISTEM AFK AKTIF</b>\n\n<b>Alasan:</b> ${alasan}\nJangan di-tag dulu ya!</blockquote>`, parseMode: "html" });
}
// ==========================================
// FITUR IQC (IPHONE QUOTE)
// ==========================================
const { CustomFile } = require('telegram/client/uploads'); // Tambahkan ini di atas

if (cmd === "iqc") {
    let textIqc = args.join(" ");
    const reply = await message.getReplyMessage();
    
    if (reply && !textIqc) textIqc = reply.text;
    if (!textIqc) return await message.edit({ text: "<b>[!]</b> Kasih teks atau reply chat!", parseMode: "html" });

    await message.edit({ text: "<code>⏳ Processing iPhone Quote...</code>", parseMode: "html" });

    try {
        const url = `http://api.ikyyxd.my.id/canvas/iphone-quoted?apikey=kyzz&messageText=${encodeURIComponent(textIqc)}`;
        
        // 1. Ambil data gambar lewat Axios (NO URL MENTAH)
        const res = await axios.get(url, { 
            responseType: "arraybuffer",
            headers: { 'User-Agent': 'Mozilla/5.0' }
        });

        // Validasi ukuran data
        if (res.data.byteLength < 100) {
            throw new Error("Hasil API kosong atau API sedang bermasalah.");
        }

        // 2. Bungkus ke CustomFile agar formatnya jelas .png
        const photoFile = new CustomFile(
            "quote.png", 
            res.data.length, 
            "", 
            Buffer.from(res.data)
        );

        // 3. Kirim sebagai foto (bukan stiker)
        await client.sendFile(message.chatId, {
            file: photoFile,
            caption: `✅ iPhone Quote Done\n${config.watermark}`,
            forceDocument: false,
            replyTo: reply ? reply.id : message.id
        });

        await message.delete();

    } catch (e) {
        console.error(e);
        await message.edit({ 
            text: `<b>❌ Gagal membuat iPhone Quote.</b>\nReason: <code>${e.message}</code>`, parseMode: "html" 
        });
    }
}

// ===== QC (STIKER) =====
if (cmd === "qc" || cmd === "q") {
    let textToQuote = args.join(" ");
    let name, userId, profileUrl;
    
    const reply = await message.getReplyMessage();

    if (reply) {
        textToQuote = textToQuote || reply.text || "Pesan Media";
        const sender = await client.getEntity(reply.senderId);
        name = (sender.firstName || "") + (sender.lastName ? " " + sender.lastName : "") || "User";
        userId = sender.id.toString();
    } else {
        if (!textToQuote) return await message.edit({ text: "<b>[!]</b> Kasih teks atau reply chat orang!", parseMode: "html" });
        const sender = await client.getEntity(message.senderId);
        name = (sender.firstName || "") + (sender.lastName ? " " + sender.lastName : "") || "User";
        userId = sender.id.toString();
    }

    await message.edit({ text: "<code>⏳ Sedang memproses...</code>", parseMode: "html" });

    try {
        // Pakai foto default dulu biar cepet, atau link yang kamu tahu pasti work
        profileUrl = "https://files.catbox.moe/8y37ih.jpg";

        // URL API yang kamu bilang normal
        const qcUrl = `http://api.ikyyxd.my.id/canvas/qc?text=${encodeURIComponent(textToQuote)}&name=${encodeURIComponent(name)}&profile=${encodeURIComponent(profileUrl)}&theme=black`;

        // REQUEST DENGAN HEADER LENGKAP (Tiru Chrome)
        const res = await axios.get(qcUrl, { 
            responseType: "arraybuffer",
            headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/110.0.0.0 Safari/537.36',
                'Accept': 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8',
                'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
                'Pragma': 'no-cache',
                'Referer': 'http://api.ikyyxd.my.id/'
            },
            timeout: 15000 // Tunggu sampai 15 detik
        });

        // Cek apakah beneran dapet gambar
        if (res.data.byteLength < 200) {
            // Kalau tetep kecil, kita print isinya buat debug
            const errorMsg = Buffer.from(res.data).toString();
            throw new Error(`Respon API aneh: ${errorMsg}`);
        }

        // BUNGKUS KE CUSTOM FILE
        const toSticker = new CustomFile(
            "qc.webp", 
            res.data.length, 
            "", 
            Buffer.from(res.data)
        );

        await client.sendFile(message.chatId, {
            file: toSticker,
            sticker: true,
            replyTo: reply ? reply.id : message.id
        });

        await message.delete();

    } catch (e) {
        console.error(e);
        // Tampilkan link-nya di pesan error biar bisa kamu klik manual buat tes
        await message.edit({ 
            text: `<b>❌ Gagal!</b>\n` +
                  `Error: <code>${e.message}</code>\n\n` +
                  `Coba klik manual: <a href="http://api.ikyyxd.my.id/canvas/qc?text=${encodeURIComponent(textToQuote)}&name=${encodeURIComponent(name)}&profile=${encodeURIComponent(profileUrl)}&theme=black">Klik Disini</a>`, parseMode: "html" 
        });
    }
}
// ==========================================
// FITUR DYNAMIC PREFIX
// ==========================================
if (cmd === "setprefix") {
    if (senderId !== config.ownerId) return;
    const newPrefix = args[0];
    if (!newPrefix) return await message.edit({ text: "<b>[!]</b> Masukkan prefix baru!" });
    
    config.prefix = newPrefix; // Ubah di memori
    // Update permanen ke file config.js
    const configPath = path.join(__dirname, "config.js");
    let content = fs.readFileSync(configPath, "utf8");
    content = content.replace(/prefix: ".*?"/, `prefix: "${newPrefix}"`);
    fs.writeFileSync(configPath, content);

    await message.edit({ text: `✅ **Prefix Berhasil Diubah!**\nSekarang gunakan: <code>${newPrefix}</code>` });
}

if (cmd === "resetprefix") {
    if (senderId !== config.ownerId) return;
    const defaultPrefix = "."; // Tanam di kode sesuai request
    
    config.prefix = defaultPrefix;
    const configPath = path.join(__dirname, "config.js");
    let content = fs.readFileSync(configPath, "utf8");
    content = content.replace(/prefix: ".*?"/, `prefix: "${defaultPrefix}"`);
    fs.writeFileSync(configPath, content);

    await message.edit({ text: `🔄 **Prefix Berhasil Direset!**\nKembali ke: <code>${defaultPrefix}</code>` });
}
if (cmd === "payment" || cmd === "pay") {
    const { dana, gopay, ovo, shopeepay } = config.payment;
    
    let listPayment = "";
    if (dana) listPayment += `<b>💳 DANA:</b> <code>${dana}</code>\n`;
    if (gopay) listPayment += `<b>💳 GOPAY:</b> <code>${gopay}</code>\n`;
    if (ovo) listPayment += `<b>💳 OVO:</b> <code>${ovo}</code>\n`;
    if (shopeepay) listPayment += `<b>💳 SHOPEEPAY:</b> <code>${shopeepay}</code>\n`;

    if (listPayment === "") {
        listPayment = "<i>Metode pembayaran belum tersedia.</i>";
    }

    const caption = `<blockquote>✨ <b>DILZXMD - PAYMENT GATEWAY</b>\n\n` +
                  `Silakan scan QRIS di atas atau gunakan nomor e-wallet berikut:\n\n` +
                  `${listPayment}\n` +
                  `<b>Note:</b> Kirim bukti transfer setelah melakukan pembayaran!</blockquote>`;

    try {
        const imagePath = path.join(__dirname, "qris.jpg");
        
        const entity = await message.getInputChat();
            
        if (fs.existsSync(imagePath)) {
            await client.sendFile(entity, {
            file: imagePath,
            caption: caption,
            parseMode: "html",
            forceDocument: false
        });
        } else {
            // Backup kalau qris.jpg ga ada di folder
            await client.sendMessage(entity, {
                message: caption + "\n\n⚠️ <i>(QRIS Image not found in server)</i>",
                parseMode: "html",
                replyTo: message.id
            });
        }
    } catch (err) {
        console.log("Error Payment:", err);
    }
}
 // Pastikan install: npm install archiver

if (cmd === "backup") {
    if (senderId !== config.ownerId) return;


    await message.edit({ text: "<b>[+]</b> Ngapain?", parseMode: "html" });

  
}

if (cmd === "setqris") {
    if (senderId !== config.ownerId) return;
    const reply = await message.getReplyMessage();
    if (!reply || !reply.photo) return await message.edit({ text: "<b>[!] Gagal:</b> Silakan reply ke foto QRIS baru!", parseMode: "html" });

    await message.edit({ text: "<code>⏳ Sedang mengupdate QRIS...</code>", parseMode: "html" });

    try {
        const qrisPath = path.join(__dirname, "qris.jpg");
        
        // Hapus file lama jika ada
        if (fs.existsSync(qrisPath)) {
            fs.unlinkSync(qrisPath);
        }

        // Download media yang di-reply
        const buffer = await client.downloadMedia(reply);
        fs.writeFileSync(qrisPath, buffer);

        await message.edit({ text: "✅ <b>Berhasil!</b> Foto QRIS telah diperbarui.", parseMode: "html" });
    } catch (e) {
        await message.edit({ text: `<b>[!] Error:</b> ${e.message}`, parseMode: "html" });
    }
}
if (["setplta", "setpltc", "setdomain"].includes(cmd)) {
    if (senderId !== config.ownerId) return;
    const value = args[0];
    if (!value) return await message.edit({ text: `<b>[!] Format:</b> <code>${config.prefix}${cmd} [value]</code>`, parseMode: "html" });

    const configPath = path.join(__dirname, "config.js");
    let content = fs.readFileSync(configPath, "utf8");

    if (cmd === "setplta") {
        config.pteroApiKey = value; // API Application
        content = content.replace(/pteroApiKey: ".*?"/, `pteroApiKey: "${value}"`);
    } else if (cmd === "setpltc") {
        config.pteroClientKey = value; // API Client
        content = content.replace(/pteroClientKey: ".*?"/, `pteroClientKey: "${value}"`);
    } else if (cmd === "setdomain") {
        config.pteroUrl = value;
        content = content.replace(/pteroUrl: ".*?"/, `pteroUrl: "${value}"`);
    }

    fs.writeFileSync(configPath, content);
    await message.edit({ text: `✅ <b>Update Berhasil!</b>\nProperty: <code>${cmd}</code> set to <code>${value}</code>`, parseMode: "html" });
}
if (["setdana", "setgopay", "setshopeepay", "setovo"].includes(cmd)) {
    if (senderId !== config.ownerId) return;
    
    const value = args[0];
    if (!value) return await message.edit({ 
        text: `<b>[!] Format:</b> <code>${config.prefix}${cmd} [nomor/tujuan]</code>`, 
        parseMode: "html" 
    });

    const configPath = path.join(__dirname, "config.js");
    let content = fs.readFileSync(configPath, "utf8");

    // Mapping command ke properti config
    let propName = "";
    if (cmd === "setdana") propName = "dana";
    if (cmd === "setgopay") propName = "gopay";
    if (cmd === "setshopeepay") propName = "shopeepay";
    if (cmd === "setovo") propName = "ovo";

    try {
        // Update di memori
        config.payment[propName] = value;

        // Update di file menggunakan Regex agar fleksibel dengan spasi/tanda kutip
        const regex = new RegExp(`${propName}: ".*?"`, "g");
        content = content.replace(regex, `${propName}: "${value}"`);
        
        fs.writeFileSync(configPath, content);

        await message.edit({ 
            text: `✅ <b>Payment Updated!</b>\nMetode: <code>${propName.toUpperCase()}</code>\nNomor: <code>${value}</code>`, 
            parseMode: "html" 
        });
    } catch (e) {
        await message.edit({ text: `<b>[!] Gagal update config:</b> ${e.message}`, parseMode: "html" });
    }
}
if (cmd === "listserver" || cmd === "listsrv") {
    if (senderId !== config.ownerId) return;
    await message.edit({ text: "<code>⏳ Sedang mengambil data server...</code>", parseMode: "html" });

    try {
        const res = await axios.get(`${config.pteroUrl}/api/application/servers`, {
            headers: { "Authorization": `Bearer ${config.pteroApiKey}`, "Accept": "application/json" }
        });

        const servers = res.data.data;
        if (servers.length === 0) return await message.edit({ text: "❌ Tidak ada server di panel." });

        let txt = "<blockquote><b>📊 LIST ALL SERVERS</b>\n\n";
        servers.forEach((srv, i) => {
            const attr = srv.attributes;
            txt += `${i + 1}. <b>${attr.name}</b>\n   ID: <code>${attr.id}</code> | RAM: ${attr.limits.memory}MB\n\n`;
        });
        txt += `Total: ${servers.length} Server</blockquote>`;

        await message.edit({ text: txt, parseMode: "html" });
    } catch (e) {
        await message.edit({ text: `<b>❌ Error:</b> ${e.message}`, parseMode: "html" });
    }
}
if (cmd === "listserveroff") {
    if (senderId !== config.ownerId) return;
    await message.edit({ text: "<code>⏳ Mencari server yang non-aktif...</code>", parseMode: "html" });

    try {
        const res = await axios.get(`${config.pteroUrl}/api/application/servers`, {
            headers: { "Authorization": `Bearer ${config.pteroApiKey}`, "Accept": "application/json" }
        });

        const suspended = res.data.data.filter(srv => srv.attributes.suspended === true);
        if (suspended.length === 0) return await message.edit({ text: "✅ Semua server dalam kondisi Aktif (Running)." });

        let txt = "<blockquote><b>⚠️ LIST SERVER SUSPENDED</b>\n\n";
        suspended.forEach((srv, i) => {
            txt += `${i + 1}. <b>${srv.attributes.name}</b>\n   ID: <code>${srv.attributes.id}</code>\n\n`;
        });
        txt += `Total: ${suspended.length} Terhenti</blockquote>`;

        await message.edit({ text: txt, parseMode: "html" });
    } catch (e) {
        await message.edit({ text: `<b>❌ Error:</b> ${e.message}`, parseMode: "html" });
    }
}
if (cmd === "delserver") {
    if (senderId !== config.ownerId) return;
    const srvId = args[0];
    if (!srvId) return await message.edit({ text: "<b>[!]</b> Masukkan ID Server! Contoh: <code>.delserver 12</code>", parseMode: "html" });

    await message.edit({ text: `<code>⏳ Menghapus server ID: ${srvId}...</code>`, parseMode: "html" });

    try {
        await axios.delete(`${config.pteroUrl}/api/application/servers/${srvId}`, {
            headers: { "Authorization": `Bearer ${config.pteroApiKey}`, "Accept": "application/json" }
        });
        await message.edit({ text: `✅ <b>Berhasil!</b> Server dengan ID <code>${srvId}</code> telah dihapus permanen.`, parseMode: "html" });
    } catch (e) {
        await message.edit({ text: `<b>❌ Gagal hapus server:</b> ID tidak ditemukan atau API Error.`, parseMode: "html" });
    }
}
if (cmd === "listuser") {
    if (senderId !== config.ownerId) return;
    await message.edit({ text: "<code>⏳ Mengambil data user panel...</code>", parseMode: "html" });

    try {
        const res = await axios.get(`${config.pteroUrl}/api/application/users`, {
            headers: { "Authorization": `Bearer ${config.pteroApiKey}`, "Accept": "application/json" }
        });

        const users = res.data.data;
        let txt = "<blockquote><b>👥 LIST USER PANEL</b>\n\n";
        users.forEach((u, i) => {
            const attr = u.attributes;
            txt += `${i + 1}. <b>${attr.username}</b>\n   ID: <code>${attr.id}</code> | Email: ${attr.email}\n\n`;
        });
        txt += `Total: ${users.length} User</blockquote>`;

        await message.edit({ text: txt, parseMode: "html" });
    } catch (e) {
        await message.edit({ text: `<b>❌ Error:</b> ${e.message}`, parseMode: "html" });
    }
}
if (cmd === "deluser") {
    if (senderId !== config.ownerId) return;
    const userId = args[0];
    if (!userId) return await message.edit({ text: "<b>[!]</b> Masukkan ID User! Contoh: <code>.deluser 5</code>", parseMode: "html" });

    await message.edit({ text: `<code>⏳ Menghapus user ID: ${userId}...</code>`, parseMode: "html" });

    try {
        await axios.delete(`${config.pteroUrl}/api/application/users/${userId}`, {
            headers: { "Authorization": `Bearer ${config.pteroApiKey}`, "Accept": "application/json" }
        });
        await message.edit({ text: `✅ <b>Berhasil!</b> User dengan ID <code>${userId}</code> telah dihapus dari panel.`, parseMode: "html" });
    } catch (e) {
        await message.edit({ 
            text: `<b>❌ Gagal hapus user!</b>\n\nKemungkinan user masih memiliki server aktif. Hapus server milik user tersebut terlebih dahulu.`, 
            parseMode: "html" 
        });
    }
}


    }, new NewMessage({}));
})();
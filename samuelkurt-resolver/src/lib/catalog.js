'use strict';
// Fixed data: suggested lists and upstream servers, services that can be blocked with one switch, safe search.

const LISTS = [
  { name: 'StevenBlack Unified hosts', url: 'https://raw.githubusercontent.com/StevenBlack/hosts/master/hosts', note: 'Ads and malware, about 90,000 names. The list Pi-hole starts with.' },
  { name: 'HaGeZi Light', url: 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/light-onlydomains.txt', note: 'Basic protection, rarely breaks anything, about 90,000 domains' },
  { name: 'HaGeZi Normal', url: 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/multi-onlydomains.txt', note: 'Ads, tracking, phishing, malware, about 180,000 domains' },
  { name: 'HaGeZi Pro', url: 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/pro-onlydomains.txt', note: 'Stricter, about 240,000 domains' },
  { name: 'HaGeZi DoH/VPN bypass', url: 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/doh-onlydomains.txt', note: 'Encrypted DNS servers that apps use to get around this resolver' },
  { name: 'HaGeZi Gambling', url: 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/gambling-onlydomains.txt', note: 'Gambling sites' },
  { name: 'HaGeZi NSFW', url: 'https://raw.githubusercontent.com/hagezi/dns-blocklists/main/wildcard/nsfw-onlydomains.txt', note: 'Adult content' },
];

// address: see parseUpstream in validate.js. "filter" marks servers that block names themselves.
const UPSTREAMS = [
  { name: 'Quad9 (HTTPS)', address: 'https://dns.quad9.net/dns-query@9.9.9.9', note: 'Switzerland, blocks malware', filter: true },
  { name: 'Quad9 (TLS)', address: 'tls://dns.quad9.net@9.9.9.9', note: 'Switzerland, blocks malware', filter: true },
  { name: 'Cloudflare (HTTPS)', address: 'https://cloudflare-dns.com/dns-query@1.1.1.1', note: 'USA' },
  { name: 'Cloudflare (TLS)', address: 'tls://one.one.one.one@1.1.1.1', note: 'USA' },
  { name: 'Cloudflare for Families (HTTPS)', address: 'https://family.cloudflare-dns.com/dns-query@1.1.1.3', note: 'Blocks malware and adult content', filter: true },
  { name: 'DNS4EU unfiltered (HTTPS)', address: 'https://unfiltered.joindns4.eu/dns-query', note: 'European Union' },
  { name: 'DNS4EU protective (HTTPS)', address: 'https://protective.joindns4.eu/dns-query', note: 'European Union, blocks malware', filter: true },
  { name: 'Digitale Gesellschaft (HTTPS)', address: 'https://dns.digitale-gesellschaft.ch/dns-query', note: 'Switzerland, non-profit' },
  { name: 'dnsforge.de (HTTPS)', address: 'https://dnsforge.de/dns-query', note: 'Germany, blocks ads', filter: true },
  { name: 'AdGuard DNS (HTTPS)', address: 'https://dns.adguard-dns.com/dns-query@94.140.14.14', note: 'Blocks ads', filter: true },
  { name: 'Google (HTTPS)', address: 'https://dns.google/dns-query@8.8.8.8', note: 'USA' },
  { name: 'Google (TLS)', address: 'tls://dns.google@8.8.8.8', note: 'USA' },
  { name: 'OpenDNS (HTTPS)', address: 'https://doh.opendns.com/dns-query', note: 'Cisco, USA', filter: true },
  { name: 'Quad9 (unencrypted)', address: '9.9.9.9', note: 'Readable on the way', filter: true },
  { name: 'Cloudflare (unencrypted)', address: '1.1.1.1', note: 'Readable on the way' },
  { name: 'Google (unencrypted)', address: '8.8.8.8', note: 'Readable on the way' },
];

// Each name covers its subdomains.
const SERVICES = {
  youtube: { name: 'YouTube', domains: ['youtube.com', 'youtu.be', 'ytimg.com', 'googlevideo.com', 'youtube-nocookie.com', 'youtubei.googleapis.com', 'youtube.googleapis.com', 'youtubekids.com', 'yt.be'] },
  tiktok: { name: 'TikTok', domains: ['tiktok.com', 'tiktokcdn.com', 'tiktokcdn-us.com', 'tiktokcdn-eu.com', 'tiktokv.com', 'tiktokv.eu', 'tiktokw.eu', 'musical.ly', 'muscdn.com', 'byteoversea.com', 'ibytedtos.com', 'ttwstatic.com', 'ttlivecdn.com'] },
  instagram: { name: 'Instagram', domains: ['instagram.com', 'cdninstagram.com', 'ig.me', 'instagr.am'] },
  facebook: { name: 'Facebook', domains: ['facebook.com', 'facebook.net', 'fbcdn.net', 'fb.com', 'fb.me', 'fbsbx.com', 'messenger.com', 'm.me'] },
  whatsapp: { name: 'WhatsApp', domains: ['whatsapp.com', 'whatsapp.net', 'wa.me'] },
  snapchat: { name: 'Snapchat', domains: ['snapchat.com', 'snap.com', 'sc-cdn.net', 'snapkit.com', 'snapads.com', 'snap-dev.net', 'feelinsonice.com'] },
  x: { name: 'X (Twitter)', domains: ['twitter.com', 'x.com', 't.co', 'twimg.com', 'twttr.com', 'periscope.tv', 'pscp.tv'] },
  reddit: { name: 'Reddit', domains: ['reddit.com', 'redd.it', 'redditmedia.com', 'redditstatic.com'] },
  discord: { name: 'Discord', domains: ['discord.com', 'discord.gg', 'discordapp.com', 'discordapp.net', 'discord.media'] },
  telegram: { name: 'Telegram', domains: ['telegram.org', 't.me', 'telegram.me', 'telegra.ph', 'telesco.pe'] },
  twitch: { name: 'Twitch', domains: ['twitch.tv', 'ttvnw.net', 'jtvnw.net', 'twitchcdn.net', 'live-video.net'] },
  netflix: { name: 'Netflix', domains: ['netflix.com', 'netflix.net', 'nflxvideo.net', 'nflximg.net', 'nflximg.com', 'nflxext.com', 'nflxso.net'] },
  disney: { name: 'Disney+', domains: ['disneyplus.com', 'disney-plus.net', 'dssott.com', 'bamgrid.com', 'disneystreaming.com'] },
  primevideo: { name: 'Prime Video', domains: ['primevideo.com', 'amazonvideo.com', 'aiv-cdn.net', 'aiv-delivery.net', 'pv-cdn.net'] },
  spotify: { name: 'Spotify', domains: ['spotify.com', 'scdn.co', 'spotifycdn.com', 'spoti.fi', 'spotifycdn.net'] },
  steam: { name: 'Steam', domains: ['steampowered.com', 'steamcommunity.com', 'steamstatic.com', 'steamcontent.com', 'steamusercontent.com', 'steamserver.net', 'steamgames.com'] },
  epicgames: { name: 'Epic Games, Fortnite', domains: ['epicgames.com', 'epicgames.dev', 'fortnite.com', 'unrealengine.com', 'easyanticheat.net', 'on.epicgames.com'] },
  roblox: { name: 'Roblox', domains: ['roblox.com', 'rbxcdn.com', 'rbx.com', 'rbxtrk.com'] },
  minecraft: { name: 'Minecraft', domains: ['minecraft.net', 'mojang.com', 'minecraftservices.com', 'minecraft-services.net'] },
  playstation: { name: 'PlayStation Network', domains: ['playstation.com', 'playstation.net', 'sonyentertainmentnetwork.com'] },
  xbox: { name: 'Xbox Live', domains: ['xbox.com', 'xboxlive.com', 'xboxservices.com', 'gamepass.com'] },
  nintendo: { name: 'Nintendo online', domains: ['nintendo.com', 'nintendo.net', 'nintendo.eu', 'nintendowifi.net'] },
  tinder: { name: 'Tinder', domains: ['tinder.com', 'gotinder.com', 'tindersparks.com'] },
  temu: { name: 'Temu, Shein, AliExpress', domains: ['temu.com', 'kwcdn.com', 'shein.com', 'sheingsp.com', 'aliexpress.com', 'aliexpress-media.com', 'alicdn.com'] },
  chatgpt: { name: 'ChatGPT', domains: ['chatgpt.com', 'openai.com', 'oaistatic.com', 'oaiusercontent.com'] },
};

// Search engines answer these names with their filtered version.
const SAFE = new Map(Object.entries({
  'www.bing.com': 'strict.bing.com',
  'duckduckgo.com': 'safe.duckduckgo.com', 'www.duckduckgo.com': 'safe.duckduckgo.com', 'start.duckduckgo.com': 'safe.duckduckgo.com',
  'www.youtube.com': 'restrict.youtube.com', 'm.youtube.com': 'restrict.youtube.com', 'youtubei.googleapis.com': 'restrict.youtube.com', 'youtube.googleapis.com': 'restrict.youtube.com', 'www.youtube-nocookie.com': 'restrict.youtube.com',
  'pixabay.com': 'safesearch.pixabay.com',
  'www.ecosia.org': 'strict-safe-search.ecosia.org',
  'search.brave.com': 'forcesafe.search.brave.com',
  'api.qwant.com': 'safeapi.qwant.com',
}));
const GOOGLE = /^(www\.)?google\.(com|[a-z]{2}|com?\.[a-z]{2})$/;
const safeSearchTarget = (name) => SAFE.get(name) || (GOOGLE.test(name) ? 'forcesafesearch.google.com' : null);

module.exports = { LISTS, UPSTREAMS, SERVICES, safeSearchTarget };

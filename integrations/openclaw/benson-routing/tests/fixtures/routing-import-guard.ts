import fs from "node:fs";
import fsPromises from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";

const deny = (name: string) => () => { throw new Error("side_effect:" + name); };
for (const name of ["writeFileSync", "appendFileSync", "createWriteStream", "rmSync", "unlinkSync", "renameSync", "mkdirSync"]) {
  Object.defineProperty(fs, name, { value: deny("fs." + name) });
}
for (const name of ["writeFile", "appendFile", "rm", "unlink", "rename", "mkdir"]) {
  Object.defineProperty(fsPromises, name, { value: deny("fsPromises." + name) });
}
http.request = deny("http.request");
http.get = deny("http.get");
https.request = deny("https.request");
https.get = deny("https.get");
Object.defineProperty(net, "connect", { value: deny("net.connect") });
Object.defineProperty(globalThis, "fetch", { value: deny("fetch") });
Object.defineProperty(globalThis, "setTimeout", { value: deny("setTimeout") });
Object.defineProperty(globalThis, "setInterval", { value: deny("setInterval") });
Object.defineProperty(globalThis, "setImmediate", { value: deny("setImmediate") });
Object.defineProperty(globalThis, "sessions_spawn", { value: deny("sessions_spawn") });
Object.defineProperty(globalThis, "dispatch", { value: deny("dispatch") });
const originalEnv = process.env;
const guardedEnv = new Proxy(originalEnv, {
  get(target, property, receiver) {
    if (new Error().stack?.split("\n").some(frame => frame.includes("/benson-routing/") && !frame.includes(import.meta.url))) {
      throw new Error("side_effect:process.env");
    }
    return Reflect.get(target, property, receiver);
  },
});
Object.defineProperty(process, "env", {
  configurable: true,
  value: guardedEnv,
  writable: true,
});

const urls = JSON.parse(process.argv[2]!) as string[];
for (const [index, url] of urls.entries()) {
  await import(url + "?side-effect-guard=" + index);
}
fs.writeSync(1, "PASS");

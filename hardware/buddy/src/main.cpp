#include "board.h"
#include "link.h"
#include "sound.h"
#include "touch.h"
#include <Arduino.h>
#include <ArduinoJson.h>
#include <TFT_eSPI.h>

namespace {
TFT_eSPI lcd;
TFT_eSprite canvas(&lcd);
DynamicJsonDocument *state, *incoming;
Link active = USB;
enum Screen { Home, Inbox, Activity, Confirm };
Screen page = Home;
int item = 0, choice = 0, notice = 0;
uint32_t received, drawn, pressed, toastAt, lastTap;
bool connected = false, muted = true, down = false, waiting = false,
     dirty = true, hasTouch = false;
String toast, decision, selected, requestCopy;
int16_t startX, startY;
constexpr uint16_t bg = 0x0863, panel = 0x1106, dim = 0x9517, white = 0xefdf,
                   mint = 0x4f79, blue = 0x655f, amber = 0xfe0a, red = 0xfb70,
                   ink = 0x0063;
JsonArray tasks() { return (*state)["needs_you"].as<JsonArray>(); }
JsonArray news() { return (*state)["recent"].as<JsonArray>(); }
void text(String s, int x, int y, uint16_t color = white, int font = 2,
          uint8_t align = MC_DATUM) {
  canvas.setTextDatum(align);
  canvas.setTextColor(color);
  canvas.drawString(s, x, y, font);
}
void box(int x, int y, int w, int h, uint16_t color, int radius = 10) {
  canvas.fillRoundRect(x, y, w, h, radius, color);
}
void button(String label, int x, int y, int w, uint16_t color = panel) {
  box(x, y, w, 41, color);
  canvas.setFreeFont(&FreeSansBold9pt7b);
  text(label, x + w / 2, y + 20, color == panel ? white : ink,
       canvas.textWidth(label, 1) <= w - 10 ? 1 : 2);
  canvas.setTextFont(2);
}
void message(String s) {
  toast = s;
  toastAt = millis();
  dirty = true;
}
String compact(long n) {
  if (n >= 1000000)
    return String(n / 1000000.f, 1) + "M";
  if (n >= 1000)
    return String(n / 1000.f, 1) + "k";
  return String(n);
}
bool printable(String s) {
  for (char c : s)
    if (c < 32 || c > 126)
      return false;
  return true;
}
String fit(String s, int width, int font = 2) {
  if (canvas.textWidth(s, font) <= width)
    return s;
  while (s.length() && canvas.textWidth(s + "...", font) > width)
    s.remove(s.length() - 1);
  return s + "...";
}
bool wrap(String s, int y, int lines, uint16_t color = white) {
  bool valid = printable(s);
  for (int row = 0; row < lines && s.length(); row++) {
    int count = 0, space = 0;
    while (count < int(s.length()) &&
           canvas.textWidth(s.substring(0, count + 1), 2) <= 200) {
      if (s[count] == ' ')
        space = count + 1;
      count++;
    }
    if (count < int(s.length()) && space)
      count = space;
    if (!count)
      return false;
    if (row == lines - 1 && count < int(s.length())) {
      text(fit(s, 200), 20, y, color, 2, ML_DATUM);
      return false;
    }
    text(s.substring(0, count), 20, y, color, 2, ML_DATUM);
    s.remove(0, count);
    y += 18;
  }
  return valid && s.isEmpty();
}
void sparkle(int x, int y, int size, uint16_t color) {
  for (int i = -size; i <= size; i++) {
    int w = 1 + (size - abs(i)) * (size - abs(i)) / (size * 3);
    canvas.drawFastHLine(x - w, y + i, w * 2 + 1, color);
  }
}
void face(String mood, uint16_t accent) {
  float t = millis() / 560.f;
  int y = 96 + int(4 * sin(t));
  int look = mood == "busy" ? int(6 * sin(2 * t)) : 0;
  bool blink = (millis() % 3600) < 145;
  for (int r = 61; r > 28; r -= 2)
    canvas.fillEllipse(120, 96, 42 + r, r,
                       canvas.alphaBlend((61 - r) * 2, accent, bg));
  for (int i = 0; i < 36; i++) {
    float a = i * PI / 18;
    int radius = i % 3 ? 2 : 4;
    uint16_t shade =
        canvas.alphaBlend(45 + int(40 * (1 + cos(a * 2 - t))), accent, bg);
    canvas.drawLine(120 + int(97 * cos(a)), 96 + int(57 * sin(a)),
                    120 + int((97 + radius) * cos(a)),
                    96 + int((57 + radius) * sin(a)), shade);
  }
  for (int i = 0; i < 6; i++) {
    float a = t * .48f + i * PI / 3;
    canvas.fillCircle(120 + int(85 * cos(a)), 96 + int(53 * sin(a)),
                      i % 2 ? 2 : 1, i % 2 ? accent : dim);
  }
  sparkle(31, y - 30, 4 + int(2 * cos(t)), accent);
  sparkle(204, y + 22, 5, white);
  canvas.fillEllipse(120, 150, 40 + int(4 * sin(t)), 4, 0x1148);
  canvas.drawWideLine(120, y - 34, 128, y - 49, 4, dim);
  canvas.fillCircle(128, y - 49, 6, accent);
  canvas.fillCircle(126, y - 51, 2, white);
  box(52, y - 14, 136, 30, accent, 9);
  box(60, y - 37, 120, 77, 0x84b6, 29);
  box(60, y - 39, 120, 74, white, 29);
  box(68, y - 30, 104, 58, 0x21cc, 23);
  box(70, y - 28, 100, 54, ink, 22);
  for (int x : {99, 141}) {
    if (blink || !connected)
      box(x - 9, y, 18, 4, accent, 2);
    else if (mood == "celebrate") {
      canvas.drawWideLine(x - 8, y, x, y - 8, 4, accent);
      canvas.drawWideLine(x, y - 8, x + 8, y, 4, accent);
    } else {
      box(x - 6 + look, y - 14, 13, 23, accent, 6);
      canvas.fillCircle(x - 2 + look, y - 9, 2, white);
    }
    canvas.drawFastHLine(x - 7, y + 13, 14, 0x3aaf);
  }
  if (mood == "attention")
    canvas.drawCircle(120, y + 9, 4, accent);
  else if (mood == "error")
    canvas.drawFastHLine(114, y + 10, 13, red);
  else
    for (int i = -6; i <= 6; i++)
      canvas.fillCircle(120 + i, y + 11 - i * i / 10, 1, accent);
}
void home() {
  String mood = connected ? (*state)["mood"].as<String>() : "offline";
  uint16_t accent = mood == "attention" ? amber
                    : mood == "error"   ? red
                    : mood == "busy"    ? blue
                                        : mint;
  face(mood, accent);
  String label = !connected            ? "Standing by"
                 : mood == "attention" ? "Needs you"
                 : mood == "busy"      ? "Working"
                 : mood == "celebrate" ? "All done!"
                 : mood == "error"     ? "Check ORC"
                                       : "All clear";
  canvas.setFreeFont(&FreeSansBold12pt7b);
  text(label, 120, 174, accent, 1);
  canvas.setTextFont(2);
  if (!connected) {
    text("Start the ORC bridge", 120, 213);
    text("USB   /   Bluetooth   /   WiFi", 120, 236, dim);
    String ip = stationAddress();
    text(ip.length() ? ip : "Waiting for live data", 120, 280, dim);
    return;
  }
  box(10, 198, 220, 60, panel);
  auto stats = (*state)["sessions"];
  String values[] = {compact(stats["total"] | 0), compact(stats["working"] | 0),
                     (*state)["tokens_today"].isNull()
                         ? "--"
                         : compact((*state)["tokens_today"] | 0L)};
  const char *labels[] = {"Sessions", "Active", "Tokens"};
  for (int i = 0; i < 3; i++) {
    int x = 47 + i * 73;
    if (i)
      canvas.drawFastVLine(x - 37, 211, 34, 0x222a);
    text(values[i], x, 216, white, canvas.textWidth(values[i], 4) > 70 ? 2 : 4);
    text(labels[i], x, 241, dim);
  }
  button("Inbox  " + String(tasks().size()), 10, 268, 107,
         tasks().size() ? amber : panel);
  button("Feed  " + compact((*state)["unread"] | 0), 123, 268, 107);
}
bool safe = false;
void details() {
  bool feed = page == Activity;
  int total = feed ? news().size() : tasks().size();
  int index = feed ? notice : item;
  text(feed ? "Activity" : "Inbox", 12, 52, white, 4, ML_DATUM);
  text(total ? String(index + 1) + " / " + String(total) : "0", 224, 52, dim, 2,
       MR_DATUM);
  box(10, 75, 220, 130, panel);
  safe = false;
  if (!total)
    text(feed ? "No recent updates" : "You're caught up", 120, 138, mint);
  else if (feed) {
    auto n = news()[notice];
    text(n["unread"].as<bool>() ? "UNREAD" : "READ", 20, 94, mint, 2, ML_DATUM);
    wrap(n["line"].as<String>(), 120, 4);
    if (n["unread"])
      button("Mark read", 10, 214, 220, mint);
  } else {
    auto r = tasks()[item];
    String project = r["project"] | "ORC";
    String title = r["title"] | "";
    String prompt = r["hint"] | "";
    String header = project + " / " + title;
    text(fit(header, 200), 20, 94, amber, 2, ML_DATUM);
    safe = wrap(prompt, 119, 5) && r["actionable"].as<bool>() &&
           printable(header) && canvas.textWidth(header, 2) <= 200;
    bool approval = r["kind"] == "approval";
    String option = r["choices"][choice] | "";
    if (!approval && (!printable(option) || canvas.textWidth(option, 2) > 152 ||
                      option.isEmpty()))
      safe = false;
    if (page == Confirm && safe) {
      button("Cancel", 10, 214, 83);
      button(decision == "deny" ? "Hold to deny"
             : approval         ? "Hold to allow"
                                : "Hold to send",
             99, 214, 131, decision == "deny" ? red : mint);
      text(fit(approval ? "Check the request above" : option, 214), 120, 286,
           white);
      if (down && startX >= 99 && startY >= 214 && startY < 255)
        box(99, 258, min(131, int((millis() - pressed) * 131 / 850)), 3, white,
            1);
      return;
    }
    if (!safe)
      text("Review in ORC", 120, 234, amber);
    else if (approval) {
      button("Deny", 10, 214, 107, red);
      button("Allow", 123, 214, 107, mint);
    } else {
      button(option, 10, 214, 166, mint);
      button(">", 182, 214, 48);
    }
  }
  button("Home", 10, 268, 82);
  if (total > 1) {
    button("Prev", 98, 268, 63);
    button("Next", 167, 268, 63);
  }
}
void draw() {
  canvas.fillSprite(bg);
  canvas.fillCircle(16, 17, 4, connected ? mint : dim);
  text("ORC", 27, 17, white, 2, ML_DATUM);
  text(connected ? linkName(active) : "OFFLINE", 84, 17, dim);
  float voltage = analogReadMilliVolts(PIN_BAT_ADC) * 0.002f;
  if (voltage > 3 && voltage < 4.35)
    text(String(voltage, 2) + "V", 151, 17, dim);
  text(muted ? "Muted" : "Sound", 229, 17, muted ? dim : mint, 2, MR_DATUM);
  if (page == Home)
    home();
  else
    details();
  if (toast.length()) {
    if (millis() - toastAt < 2000) {
      box(16, 131, 208, 50, blue);
      text(toast, 120, 156, ink);
    } else
      toast = "";
  }
  canvas.pushSprite(0, 0);
  drawn = millis();
  dirty = false;
}
void sendCommand(String cmd, String id) {
  StaticJsonDocument<1024> doc;
  doc["cmd"] = cmd;
  doc["id"] = id;
  if (cmd == "respond")
    doc["decision"] = decision;
  if (cmd == "answer")
    doc["choice"] = selected;
  String out;
  serializeJson(doc, out);
  waiting = true;
  lastTap = millis();
  reply(active, out);
  message("Sending...");
  page = Home;
}
void tap(int x, int y, uint32_t duration) {
  dirty = true;
  if (y < 35 && x >= 180) {
    muted = !muted;
    if (!muted)
      sound::chime();
    return;
  }
  if (!connected || waiting || millis() - received > 30000 || toast.length())
    return;
  if (page == Home) {
    if (y >= 268 && y < 310) {
      page = x < 120 ? Inbox : Activity;
      item = notice = choice = 0;
    }
    return;
  }
  if (page == Confirm) {
    if (y >= 214 && y < 255 && x >= 99 && duration >= 850 && safe) {
      String current;
      serializeJson(tasks()[item], current);
      if (current == requestCopy)
        sendCommand(tasks()[item]["kind"] == "approval" ? "respond" : "answer",
                    tasks()[item]["id"].as<String>());
      else
        page = Home;
    } else if (x < 94 || y < 214 || y >= 255)
      page = Inbox;
    else
      message("Hold for 1 second");
    return;
  }
  bool feed = page == Activity;
  int count = feed ? news().size() : tasks().size();
  if (y >= 268 && y < 310) {
    if (x < 93)
      page = Home;
    else if (count > 1) {
      int &i = feed ? notice : item;
      i = (i + (x >= 167 ? 1 : count - 1)) % count;
      choice = 0;
    }
  } else if (y >= 214 && y < 255 && count) {
    if (feed) {
      if (news()[notice]["unread"])
        sendCommand("read", news()[notice]["id"].as<String>());
    } else if (safe) {
      auto r = tasks()[item];
      bool approval = r["kind"] == "approval";
      if (!approval && x >= 182) {
        choice = (choice + 1) % r["choices"].size();
        return;
      }
      if (approval && x > 116 && x < 123)
        return;
      decision = approval ? (x < 120 ? "deny" : "approve") : "answer";
      selected = r["choices"][choice] | "";
      requestCopy = "";
      serializeJson(r, requestCopy);
      page = Confirm;
    }
  }
}
} // namespace
void receiveLine(const String &line, Link link) {
  if (deserializeJson(*incoming, line, DeserializationOption::NestingLimit(8)))
    return;
  auto d = incoming->as<JsonObjectConst>();
  if (link == USB && d["cmd"] == "pair") {
    if (pairDevice(d)) {
      Serial.println("{\"ack\":\"pair\",\"ok\":true}");
      Serial.flush();
      delay(200);
      ESP.restart();
    } else
      Serial.println("{\"ack\":\"pair\",\"ok\":false}");
    return;
  }
  if (d["cmd"] == "status") {
    StaticJsonDocument<384> s;
    s["ack"] = "status";
    s["ok"] = true;
    s["touch"] = hasTouch;
    s["audio"] = sound::ready;
    s["muted"] = muted;
    s["uptime"] = millis();
    s["psram"] = ESP.getPsramSize();
    s["heap"] = ESP.getFreeHeap();
    s["ip"] = stationAddress();
    s["live"] = connected;
    s["link"] = linkName(active);
    s["screen"] = int(page);
    String out;
    serializeJson(s, out);
    reply(link, out);
    return;
  }
#ifdef BUDDY_BENCH
  if (link == USB && d["cmd"] == "panel") {
    draw();
    int matches = 0;
    for (int y = 8; y < 320; y += 16)
      for (int x = 8; x < 240; x += 16)
        if (lcd.readPixel(x, y) == canvas.readPixel(x, y))
          matches++;
    Serial.printf("LCD matches %d/300\n", matches);
    return;
  }
  if (link == USB && d["cmd"] == "tap") {
    tap(d["x"], d["y"], d["ms"] | 100);
    draw();
    return;
  }
  if (link == USB && d["cmd"] == "frame") {
    // Freeze one frame and read its runs in numbered blocks. Continuous raw
    // RGB streams can overrun a slow USB host and tear across animations.
    static uint8_t *runs = (uint8_t *)ps_malloc(240 * 320 * 3);
    static unsigned length = 0;
    if (!runs)
      return;
    if (d["capture"] == true) {
      draw();
      const auto *pixels = (const uint16_t *)canvas.getPointer();
      length = 0;
      for (int i = 0; i < 240 * 320;) {
        int count = 1;
        while (count < 255 && i + count < 240 * 320 &&
               pixels[i] == pixels[i + count])
          count++;
        runs[length++] = count;
        runs[length++] = pixels[i] & 255;
        runs[length++] = pixels[i] >> 8;
        i += count;
      }
    }
    unsigned offset = d["offset"] | 0U;
    if (offset < length) {
      unsigned size = min(768U, length - offset);
      uint32_t checksum = 0;
      for (unsigned i = 0; i < size; i++)
        checksum = checksum * 31 + runs[offset + i];
      Serial.printf("FRAME %u %u %u %u\n", offset, length, size, checksum);
      Serial.write(runs + offset, size);
      Serial.println();
    }
    return;
  }
#endif
  if (d["ack"].is<const char *>() && link == active && waiting) {
    waiting = false;
    message(d["ok"] ? "Saved in ORC" : "Check ORC");
    return;
  }
  if (d["v"] != 1 || !d["sessions"].is<JsonObjectConst>() ||
      !d["needs_you"].is<JsonArrayConst>() ||
      !d["recent"].is<JsonArrayConst>() || !d["mood"].is<const char *>())
    return;
  bool changed = !connected || active != link;
  bool alert =
      d["mood"] == "attention" && (changed || (*state)["mood"] != "attention");
  if (page == Inbox || page == Confirm || page == Activity) {
    String oldValue, newValue;
    if (page == Activity) {
      serializeJson(news()[notice], oldValue);
      serializeJson(d["recent"][notice], newValue);
    } else {
      serializeJson(tasks()[item], oldValue);
      serializeJson(d["needs_you"][item], newValue);
    }
    if (changed || oldValue != newValue) {
      page = Home;
      down = false;
      message("Queue updated");
    }
  }
  std::swap(state, incoming);
  active = link;
  received = millis();
  connected = true;
  dirty = true;
  if (alert && !muted)
    sound::chime();
  reply(link, "{\"ack\":\"snapshot\",\"ok\":true}");
}
void setup() {
  Serial.setRxBufferSize(4096);
  Serial.begin(115200);
  pinMode(TFT_BL, OUTPUT);
  digitalWrite(TFT_BL, LOW);
  lcd.init();
  lcd.setRotation(0);
  if (!psramFound() || !canvas.createSprite(240, 320)) {
    lcd.fillScreen(TFT_BLACK);
    lcd.drawString("PSRAM unavailable", 15, 120, 2);
    digitalWrite(TFT_BL, HIGH);
    while (true) {
      Serial.println("PSRAM unavailable");
      delay(3000);
    }
  }
  state = new DynamicJsonDocument(131072);
  incoming = new DynamicJsonDocument(131072);
  hasTouch = touch::begin();
  sound::begin();
  beginLinks();
  draw();
  digitalWrite(TFT_BL, HIGH);
  Serial.println("ORC Buddy ready");
}
void loop() {
  pollLinks();
  uint32_t now = millis();
  if (connected && now - received > 30000) {
    connected = false;
    page = Home;
    state->clear();
    dirty = true;
  }
  if (waiting && now - lastTap > 6000) {
    waiting = false;
    message("Check ORC");
  }
  int16_t x, y;
  if (hasTouch && touch::read(x, y)) {
    if (!down) {
      down = true;
      pressed = now;
      startX = x;
      startY = y;
    }
    if (abs(x - startX) > 14 || abs(y - startY) > 14)
      startY = -100;
  } else if (down) {
    down = false;
    if (startY >= 0 && now - pressed >= 25)
      tap(startX, startY, now - pressed);
  }
  if (dirty ||
      now - drawn >= (page == Home || down || toast.length() ? 75 : 1000))
    draw();
  delay(5);
}

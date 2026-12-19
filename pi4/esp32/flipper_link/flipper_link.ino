/*
 * flipper_link: the other end of the Flipper One's Wireless link app
 * (fake-flipctl2/nrf24_link.py), on an ESP32 DevKit V1 with an nRF24L01+.
 *
 * - What the Pi sends shows in the Serial Monitor (115200 baud).
 * - A line typed in the Serial Monitor is sent to the Pi (31 characters).
 * - "ping n" from the Pi is answered with "pong n" (its Range test).
 *
 * Library: RF24 by TMRh20 (Arduino Library Manager: "RF24").
 * Board:   "ESP32 Dev Module".
 *
 * Wiring (nRF24 pin -> ESP32):
 *   1 GND  -> GND
 *   2 VCC  -> 3V3   (not 5V; a 10 uF capacitor across VCC/GND helps a lot
 *                    with the PA+LNA boards)
 *   3 CE   -> GPIO 4
 *   4 CSN  -> GPIO 5
 *   5 SCK  -> GPIO 18
 *   6 MOSI -> GPIO 23
 *   7 MISO -> GPIO 19
 *   8 IRQ  -> not used
 *
 * Radio settings must match the Pi: channel 76, 250 kbps, 16-bit CRC,
 * dynamic payloads, auto acknowledge, addresses FONE1 (Pi) / FONE2 (here).
 * Payload: 1 byte sequence number, then the text.
 */
#include <SPI.h>
#include <RF24.h>

#define PIN_CE  4
#define PIN_CSN 5

RF24 radio(PIN_CE, PIN_CSN);
const uint8_t PI_ADDR[5] = {'F', 'O', 'N', 'E', '1'};
const uint8_t MY_ADDR[5] = {'F', 'O', 'N', 'E', '2'};
uint8_t seq = 0;
String line;

bool sendText(const String &text) {
  uint8_t buf[32];
  buf[0] = ++seq;
  size_t n = min((size_t)31, (size_t)text.length());
  memcpy(buf + 1, text.c_str(), n);
  radio.stopListening();
  bool ok = radio.write(buf, n + 1);
  radio.startListening();
  return ok;
}

void setup() {
  Serial.begin(115200);
  delay(200);
  if (!radio.begin()) {
    Serial.println("nRF24 not found: check the wiring");
    while (true) delay(1000);
  }
  radio.setChannel(76);
  radio.setDataRate(RF24_250KBPS);
  radio.setPALevel(RF24_PA_HIGH);       // -6 dBm, like the Pi
  radio.setCRCLength(RF24_CRC_16);
  radio.enableDynamicPayloads();
  radio.setAutoAck(true);
  radio.setRetries(5, 15);              // 1500 us apart, 15 retries
  radio.openWritingPipe(PI_ADDR);
  radio.openReadingPipe(1, MY_ADDR);
  radio.startListening();
  Serial.println("Flipper link ready: channel 76, 250 kbps. Type a line to send it.");
}

void loop() {
  // From the Pi.
  while (radio.available()) {
    uint8_t n = radio.getDynamicPayloadSize();
    if (n < 1 || n > 32) { radio.flush_rx(); break; }
    uint8_t buf[33];
    radio.read(buf, n);
    buf[n] = 0;
    String text = String((char *)(buf + 1));
    if (text.startsWith("ping ")) {
      sendText("pong " + text.substring(5));    // the Pi's Range test
    } else {
      Serial.print("Pi: ");
      Serial.println(text);
    }
  }
  // From the Serial Monitor.
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\r') continue;
    if (c == '\n') {
      line.trim();
      if (line.length()) {
        bool ok = sendText(line);
        Serial.print(ok ? "sent: " : "not delivered: ");
        Serial.println(line);
      }
      line = "";
    } else if (line.length() < 31) {
      line += c;
    }
  }
}

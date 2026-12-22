---
tags: [runbook, tls, deutsch]
created: 2026-11-08
---
# Zertifikat erneuern (Caddy)

Caddy holt und erneuert die TLS-Zertifikate selbst. Dieser Ablauf ist nur für den Fall, dass das automatisch nicht klappt.

## Woran man es merkt
- Der Browser zeigt eine Warnung bei der Buchungsseite.
- `curl -vI https://buchen.example.test/healthz` meldet ein abgelaufenes Zertifikat.
- Die Gültigkeit beträgt 90 Tage, Caddy beginnt etwa 30 Tage vor Ablauf mit der Erneuerung.

## Vorgehen
1. `journalctl -u caddy --since "2 days ago" | grep -i acme` zeigt, woran die Erneuerung scheitert.
2. Häufigste Ursache: Port 80 ist nicht erreichbar, weil die Firewall-Regel nach einem Update verschwunden ist. Mit `ufw status` prüfen und `ufw allow 80/tcp` ergänzen.
3. Zweithäufigste Ursache: der DNS-Eintrag zeigt noch auf die alte Adresse des Servers.
4. `systemctl reload caddy` und nach einer Minute erneut mit `curl -vI` prüfen.
5. Wenn die Anbieter-Grenze für Anfragen erreicht ist (fünf Fehlversuche pro Stunde), mindestens eine Stunde warten, statt weiter zu probieren.

## Danach
Datum und Ursache ins Betriebsbuch eintragen. Die Anwendung selbst muss nicht neu gestartet werden; sie spricht nur Klartext mit Caddy auf Port 4310 ([[Architecture overview]]).

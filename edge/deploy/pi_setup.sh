#!/usr/bin/env bash
# One-time Raspberry Pi setup. Run ON THE PI:  bash ~/sar-drone/edge/deploy/pi_setup.sh
set -euo pipefail

echo "== 1. System packages (picamera2 must come from apt) =="
sudo apt update
sudo apt install -y python3-picamera2 python3-venv git

echo "== 2. Virtual env that can still see apt's picamera2 =="
cd ~/sar-drone
python3 -m venv --system-site-packages .venv
.venv/bin/pip install -r edge/requirements.txt

echo "== 3. UART for Pixhawk TELEM2 (GPIO14/15) =="
# Turn off the Linux serial login console, keep the hardware UART enabled
sudo raspi-config nonint do_serial_cons 1
sudo raspi-config nonint do_serial_hw 0
CFG=/boot/firmware/config.txt
grep -q '^enable_uart=1' $CFG || echo 'enable_uart=1' | sudo tee -a $CFG
# Give the good PL011 UART to the GPIO pins instead of Bluetooth (Pi 3B / Zero 2 W)
grep -q '^dtoverlay=disable-bt' $CFG || echo 'dtoverlay=disable-bt' | sudo tee -a $CFG
sudo systemctl disable hciuart || true

echo "== 4. Persistent Wi-Fi power-save OFF (NetworkManager) =="
for c in $(nmcli -t -f NAME,TYPE connection show | awk -F: '$2=="802-11-wireless"{print $1}'); do
  sudo nmcli connection modify "$c" 802-11-wireless.powersave 2
done

echo "== 5. Cap system logs at 100 MB =="
sudo mkdir -p /etc/systemd/journald.conf.d
printf '[Journal]\nSystemMaxUse=100M\n' | sudo tee /etc/systemd/journald.conf.d/size.conf

echo "== 6. Service =="
# The templates say /home/pi and User=pi: rewrite them for whoever runs this script.
[ -f edge/.env ] || sed "s#/home/pi#$HOME#g" edge/.env.pi.example > edge/.env
sed "s#/home/pi#$HOME#g; s#^User=pi#User=$USER#" edge/deploy/sar-edge.service \
  | sudo tee /etc/systemd/system/sar-edge.service > /dev/null
sudo systemctl daemon-reload
sudo systemctl enable sar-edge

echo "Done. Reboot now:  sudo reboot"

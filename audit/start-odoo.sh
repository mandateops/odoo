#!/usr/bin/env bash
set -euo pipefail

export REQUESTS_CA_BUNDLE="${SSL_CERT_FILE:-/etc/ssl/certs/ca-certificates.crt}"

odoo \
  --db_host=pg \
  --db_port=5432 \
  --db_user=odoo \
  --db_password=odoo \
  -d odoo_audit \
  --addons-path=/mnt/extra-addons,/usr/lib/python3/dist-packages/odoo/addons \
  -i audit_bridge \
  --without-demo=all \
  --stop-after-init \
  --log-level=warn

exec odoo \
  --db_host=pg \
  --db_port=5432 \
  --db_user=odoo \
  --db_password=odoo \
  -d odoo_audit \
  --db-filter=^odoo_audit$ \
  --addons-path=/mnt/extra-addons,/usr/lib/python3/dist-packages/odoo/addons \
  --workers=0 \
  --log-level=warn

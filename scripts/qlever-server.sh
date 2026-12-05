#!/bin/sh
# Starts a plain QLever server for Scuttlesaurus, used by
# docker-compose.qlever-server.yml. SPARQL updates are persisted, and the index
# is rebuilt in the background once enough has changed. See docs/INSTALL.md,
# "Use a plain QLever server".
set -e
cd /index

# qlever-server needs an existing index. On the first start, build one that
# holds a single marker triple; everything else arrives as SPARQL updates.
if [ ! -f rdf-store.index.pso ]; then
  echo '{ "num-triples-per-batch": 500000 }' > rdf-store.settings.json
  echo '<urn:scuttlesaurus:init> <urn:scuttlesaurus:status> "empty" <urn:scuttlesaurus:meta> .' \
    | /qlever/qlever-index -i rdf-store -s rdf-store.settings.json \
        --vocabulary-type on-disk-compressed -F nq -f -
fi

# -j 4             answer up to four queries at once
# -m / -c / -e     memory for query processing, the cache, one cache entry
# -n               no access token for updates: the port must stay private
# --no-metrics-log, --no-resource-usage-log
#                  the metrics log records the full text of every query,
#                  including every INSERT DATA, and grows by gigabytes
# --persist-updates
#                  updates survive a restart
# --rebuild-index-strategy automatic:MIN:MAX:FRACTION
#                  rebuild in the background once the updates reach FRACTION
#                  of the index size, but at least MIN and at most MAX triples
exec /qlever/qlever-server -i rdf-store -p 7001 -j 4 -m 3G -c 1G -e 512M -n \
  --no-metrics-log --no-resource-usage-log \
  --persist-updates --rebuild-index-strategy automatic:100000:2000000:0.1

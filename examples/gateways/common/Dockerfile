# The example server image: RetrySafe's runtime in front of the repo's fake MCP server.
#
# Built by build-image.sh, which packs the RetrySafe packages from this repository into ./tarballs
# first. RetrySafe is not on npm yet. Once it is, replace the tarball install with
#   RUN npm install --omit=dev retrysafe @retrysafe/tester
FROM node:22-slim

WORKDIR /opt/retrysafe
COPY tarballs/ /tmp/tarballs/
RUN npm install --omit=dev --no-audit --no-fund /tmp/tarballs/*.tgz \
 && rm -rf /tmp/tarballs /root/.npm

COPY fake-server.json http-bridge.mjs serve.sh /opt/retrysafe/
# /data is open to any user: some platforms (the Microsoft MCP gateway runs pods as user 1100)
# start the container as a user that is not "node".
RUN chmod 0755 /opt/retrysafe/serve.sh \
 && mkdir -p /data \
 && chown node:node /data \
 && chmod 1777 /data

ENV PATH="/opt/retrysafe/node_modules/.bin:${PATH}"
# /data holds the record of what was sent (ledger.db) and, for this example only, the fake provider's
# state. Mount a volume here so the record survives the container.
VOLUME /data
USER node
ENTRYPOINT ["/opt/retrysafe/serve.sh"]

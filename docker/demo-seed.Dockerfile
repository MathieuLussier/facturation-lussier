FROM api_image
WORKDIR /app/packages/db
COPY --chown=node:node seed-demo.ts demo-target.ts demo-fixtures.ts prisma/
ENTRYPOINT ["npm", "run", "db:seed:demo", "--"]
CMD []

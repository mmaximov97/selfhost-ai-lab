import type { FastifyInstance } from "fastify";

export async function registerModelRoutes(app: FastifyInstance) {
  app.get("/v1/models", async () => {
    const aliases = app.repos.modelAliases.list();
    return {
      object: "list",
      data: aliases.map((alias) => ({
        id: alias.publicName,
        created: Math.floor(new Date(alias.createdAt).getTime() / 1000),
        object: "model",
        owned_by: "ai-lab",
      })),
    };
  });
}

export const handler = async () => {
  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      status: "ok",
      service: "invox-backend-v2",
      timestamp: new Date().toISOString(),
    }),
  };
};

import axios from "axios";

export const handler = async () => {
  try {
    // Generate a temporary token for AssemblyAI real-time streaming (v3)
    const response = await axios.get(
      "https://streaming.assemblyai.com/v3/token?expires_in_seconds=600",
      {
        headers: {
          Authorization: process.env.ASSEMBLYAI_API_KEY!,
          "Content-Type": "application/json",
        },
      }
    );

    const token = response.data.token;
    return {
      statusCode: 200,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token }),
    };
  } catch (error: any) {
    console.error("AI Token Error:", JSON.stringify(error?.response?.data || error?.message));
    return {
      statusCode: 502,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: "Failed to generate temporary transcription token",
      }),
    };
  }
};

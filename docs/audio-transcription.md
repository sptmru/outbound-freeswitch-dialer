# Audio transcription

`POST /api/admin/audio/transcriptions` accepts one audio file and returns its transcript in the original language in the same HTTP response. The API sends the file to Groq using `whisper-large-v3-turbo`. It does not store the upload or transcript. The admin audit records request metadata and the outcome.

Set `GROQ_API_KEY` in the deployment `.env` and apply it through the normal API deployment. With the key unset, the endpoint returns `503`. The endpoint requires an administrator's Bearer token or session cookie. Signed-in administrators can try it from the Admin section of Swagger at `/api/docs/`. Keep the Groq key on the server.

Send `multipart/form-data` with these fields in either order.

| Field      | Required | Value                                                                                                 |
| ---------- | -------- | ----------------------------------------------------------------------------------------------------- |
| `file`     | Yes      | One non-empty FLAC, M4A, MP3, MP4, MPEG, MPGA, OGG, WAV, or WebM file, up to 25,000,000 bytes.        |
| `language` | No       | Lowercase ISO 639-1 language code, such as `ru` or `en`. The model detects the language when omitted. |

```bash
curl --fail-with-body \
  --header "Authorization: Bearer ${ADMIN_TOKEN}" \
  --form 'file=@./audio.wav' \
  --form 'language=ru' \
  "${APP_URL}/api/admin/audio/transcriptions"
```

A successful request returns `200 OK` with `Cache-Control: no-store` and a JSON response.

```json
{ "text": "Здравствуйте!" }
```

| Status        | Meaning                                                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `400`         | The upload is malformed, the file or language is invalid, or Groq rejected the audio.                                    |
| `401` / `403` | An active administrator session or token is required.                                                                    |
| `413`         | The file or multipart form exceeds the allowed limits. The nginx request size limit also applies to the complete upload. |
| `415`         | The request is missing the `multipart/form-data` content type.                                                           |
| `429`         | The organization reached a Groq rate limit. Follow `Retry-After` when present.                                           |
| `500`         | The API could not complete the request because of an internal error.                                                     |
| `502`         | The Groq request failed or Groq returned an invalid response.                                                            |
| `503`         | `GROQ_API_KEY` is unset.                                                                                                 |
| `504`         | The request to Groq timed out after 45 seconds. The API does not automatically retry it.                                 |

Groq publishes Free Plan limits of 8 hours of audio per day and 2 hours of audio per hour for this model, with request quotas also applying. See [Groq rate limits](https://console.groq.com/docs/rate-limits) and the account's Limits page for current values. For customer audio, review the organization's data controls and the provider's [retention policy](https://console.groq.com/docs/your-data).

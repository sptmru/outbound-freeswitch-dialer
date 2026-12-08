# Audio transcription

`POST /api/admin/audio/transcriptions` accepts one audio file and returns its transcript in the original language in the same HTTP response. The API sends the file to the selected provider. The API does not store the upload or transcript. The admin audit records request metadata and the outcome.

Set `AUDIO_TRANSCRIPTION_PROVIDER` and its API key in the deployment `.env` and apply the configuration through the normal API deployment.

| Provider value   | Model                    | API key          |
| ---------------- | ------------------------ | ---------------- |
| `groq` (default) | `whisper-large-v3-turbo` | `GROQ_API_KEY`   |
| `openai`         | `gpt-transcribe`         | `OPENAI_API_KEY` |

Keep the API keys on the server. With the selected provider's key unset, the endpoint returns `503`. Each request goes only to the selected provider.

The endpoint requires an administrator's Bearer token or session cookie. Signed-in administrators can try it from the Admin section of Swagger at `/api/docs/`.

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
| `400`         | The upload is malformed, the file or language is invalid, or the provider rejected the audio.                            |
| `401` / `403` | An active administrator session or token is required.                                                                    |
| `413`         | The file or multipart form exceeds the allowed limits. The nginx request size limit also applies to the complete upload. |
| `415`         | The request is missing the `multipart/form-data` content type.                                                           |
| `429`         | The provider rate limit was reached. Follow `Retry-After` when present.                                                  |
| `500`         | The API could not complete the request because of an internal error.                                                     |
| `502`         | The provider request failed or returned an invalid response.                                                             |
| `503`         | The selected provider's API key is unset.                                                                                |
| `504`         | The provider request timed out after 45 seconds. The API does not automatically retry it.                                |

Groq publishes Free Plan limits of 8 hours of audio per day and 2 hours of audio per hour for this model, with request quotas also applying. See the account's Limits page for current values. [Groq rate limits](https://console.groq.com/docs/rate-limits)

For customer audio sent to Groq, review the organization's data controls and the provider's retention policy. [Groq data controls](https://console.groq.com/docs/your-data)

OpenAI's file transcription guide describes the model and supported inputs. [OpenAI file transcription](https://developers.openai.com/api/docs/guides/speech-to-text)

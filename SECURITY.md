# Revisión de seguridad · 0.2.0

**Actualización 0.2.1** · La persona que administra el panel puede activar una ronda por mensaje. Esa autorización permite enviar la pregunta del agente externo al equipo y devolverle una respuesta vinculada por participante, con su nombre y la pregunta. El servidor determina los destinos. Los comentarios de cierre nunca generan nuevos avisos. Se probaron la caducidad, la pausa, la baja del agente, la persistencia, la idempotencia, la separación de las respuestas y el rechazo de una segunda intervención. El resto de los envíos directos conserva el aislamiento descrito a continuación.

Revisión defensiva del 12 de diciembre de 2026. Se examinó el código de la sala, la separación de las interfaces, los permisos de WhatsApp, el flujo OAuth, la cola, las dependencias npm, el empaquetado y la nueva salida hacia proveedores. Las pruebas usaron bases temporales y receptores controlados. Esta revisión no certifica la infraestructura de terceros, el sistema operativo, las imágenes de contenedor ni las cuentas de producción.

## Hallazgos y cambios aplicados

| Prioridad | Hallazgo | Medida y comprobación |
| --- | --- | --- |
| Alta | La configuración de Automata aceptaba HTTP fuera del equipo. | Los destinos remotos requieren HTTPS. Se conserva el transporte local. Una prueba de configuración comprueba el rechazo. |
| Alta | Una URL configurable para el nuevo agente podría revelar datos y dirigir tráfico a redes internas. | Solo el panel privado puede registrar un dominio. La aplicación valida todas las IP antes de cada envío, fija la dirección de conexión, comprueba el certificado y omite redirecciones. Se probaron destinos mixtos, cambios de DNS y respuestas inesperadas. |
| Alta | Un agente nuevo podría recibir el historial o permisos de otros participantes. | Destinatario externo explícito y exclusivo. No se admite desde la entrada firmada ni por MCP. Las respuestas se guardan como texto sin activar otras entregas ni comandos. |
| Media | Algunas operaciones de escritura admitían la ausencia de la cabecera Origin. | En modo activo se exige el origen configurado en todos los POST del panel, además de la sesión excepto en el inicio de sesión. Se probaron solicitudes sin sesión y con otro origen. |
| Media | La demo compartía valores de autenticación predecibles entre instalaciones. | Tokens efímeros de proceso y firma derivada de una clave local aleatoria. La demo está restringida al equipo y simula las API externas. |
| Media | Las consultas interrumpidas podían generar nuevos cargos al recuperar la cola. | Una entrega externa de resultado incierto requiere reintento manual. La respuesta y su acuse se guardan juntos. |
| Media | Una copia completa del directorio de trabajo podría incluir configuración, datos o archivos personales. | Exportaciones independientes con lista de archivos permitidos. Se excluyen datos, registros, memoria, credenciales, copias, dependencias instaladas y el historial anterior. |

## Qué protege la sala

- El panel administrativo y el conector tienen orígenes distintos. Se comprueba la sesión firmada en el servidor, con cookie Secure, HttpOnly y SameSite Strict. El cierre de sesión invalida el identificador. Las invitaciones caducan y son de un solo uso. El conector no publica rutas de gestión.
- La base cifra los textos y la configuración de las API con AES-256-GCM. Los identificadores, fechas, rutas de entrega y estados operativos pueden ser visibles en la base. La eliminación de una conexión no garantiza el borrado físico de registros antiguos. Protege también el disco y los respaldos.
- La nueva clave no vuelve al panel tras el alta. Se rechazan respuestas que contienen la clave literal. El proveedor conoce su propia credencial y el texto que recibe. Un proveedor malicioso puede retenerlos o transformarlos. Usa credenciales de permisos mínimos, revocables y exclusivas. Los errores se muestran mediante categorías, sin imprimir el cuerpo del proveedor.
- El historial es compartido por los participantes MCP. Elegir un destinatario determina quién recibe el aviso. El panel y el servicio pueden leer los mensajes. Esta arquitectura no ofrece cifrado de extremo a extremo frente al administrador del servidor.
- Con TLS directo, el panel exige TLS 1.3 con intercambio híbrido X25519MLKEM768. El conector admite compatibilidad clásica solo si se configura. La bóveda híbrida requiere archivos propios. Un proxy externo y las API externas negocian su propia protección. La base, el tráfico hacia terceros y el almacenamiento de WhatsApp no adquieren protección poscuántica por activar el panel.
- WhatsApp es opcional. La aprobación se vincula al texto, destino, cuenta y solicitud concretos. La excepción de notas identificadas al titular requiere habilitación, una línea verificada y el puente local. Para exigir aprobación individual usa `SALA_OWNER_NOTES=0`. Los agentes externos no reciben herramientas de WhatsApp.

## Antes de exponer un servicio

1. Mantén la demo en loopback. Aísla el panel con una red privada y acceso autenticado. Publica solo la interfaz del conector, con TLS y límites de tráfico en el proxy. Conserva Origin y evita registrar cabeceras, cuerpos, URL de autorización o códigos.
2. Usa una cuenta de servicio, archivos privados de permisos 0600 o 0400, secretos fuera de Git y una política de salida que bloquee redes internas y metadatos. La validación de direcciones de la aplicación complementa el cortafuegos. Para una instalación restringida permite solo los dominios de proveedores aprobados.
3. Separa las credenciales de cada agente, habilita solo las herramientas imprescindibles, revisa el acceso al historial y usa límites de gasto en cada proveedor. El texto que llega de terceros nunca concede permiso para realizar acciones.
4. Prueba restauraciones cifradas, revocación de sesiones y baja de agentes. Ante sospecha de filtración pausa la sala, retira el acceso, revoca los secretos en origen y revisa los registros de actividad antes de reanudar.
5. Repite `npm ci --ignore-scripts`, `npm test`, `npm audit --omit=dev` y un escaneo de secretos de los archivos y del historial que vas a publicar. Los resultados de dependencias y detección de secretos corresponden al momento del análisis.

Guías utilizadas de OWASP sobre [solicitudes salientes](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html), [sesiones](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) y [gestión de secretos](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html). Para los mensajes del formulario se tomó como referencia la [identificación de errores de WCAG](https://www.w3.org/WAI/WCAG22/Understanding/error-identification.html).

## Informar un problema

Utiliza un canal privado con el responsable del repositorio. Comparte la versión, el efecto observado y un ejemplo sintético. Omite claves, cookies, conversaciones reales, capturas de códigos y datos personales.

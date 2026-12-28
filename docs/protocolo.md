# El protocolo del AXT600

Lo que se sabe de cómo habla un Shure AXT600 por la red, obtenido de capturas
de Wireless Workbench escaneando una unidad con **firmware 2.1.41**
(17-10-2026). El driver (`driver/`) implementa exactamente esto, y
`__tests__/acn.test.js` comprueba byte a byte que el plugin produce los mismos
paquetes que Wireless Workbench.

## Resumen

El AXT600 habla **ACN (ANSI E1.17)** estándar: SLP para anunciarse, SDT para
la sesión y DMP para las propiedades. **Sin cifrar y sin clave**: a diferencia
del AD600, no hay derivación de clave ni nada obtenido por ingeniería inversa
del software de Shure. Cualquier implementación de E1.17 puede hablar con él.

| | |
|---|---|
| Anuncio | SLPv2 a `239.255.254.253:8427`, cada ~4 s |
| Sesión | UDP al puerto `57383` del equipo |
| Cifrado | ninguno |
| FTP (`21`) | Wireless Workbench descarga `/ram0/ssm_export.cfl` y `.dev` (listas de frecuencias). El plugin no lo usa |

## Anuncio (SLP)

```
(cid=A1B2C3D4-0000-11DD-A000-000EDDCCCCCC),(acn-fctn=AXT600),(acn-uacn=AXT600),
(acn-services=esta.dmp),
(csl-esta.dmp=esta.sdt/192.168.1.3:57383;esta.dmp/cd:CCC57006-E139-11DF-9451-0015C5F3F612),
(device-description=$:tftp://192.168.1.3/$.ddl),(csl-esta.dmp.values=version:1_interfaceId:48)
```

El plugin identifica cada equipo por su CID (`acn:<CID>` en SoundBase), que
no cambia aunque se le cambie la IP, y busca su dirección actual en los
anuncios.

El CID empieza por los cuatro últimos bytes de la MAC (MAC `00:0e:a1:b2:c3:d4` → CID `A1B2C3D4-…`), seguidos de
un sufijo fijo.

Wireless Workbench se anuncia igual, con su propio CID y `acn-fctn=WWB6`, dos
segundos antes de su primer `JOIN`, y repite el anuncio cada ~4 s. Una unidad
real no contestó al `JOIN` de un controlador que no se había anunciado, así
que el plugin también lo hace. Se anuncia como `acn-fctn=SoundBase`, con su
propio CID y su propio identificador de definición, nunca como Wireless
Workbench.

## Sesión (SDT)

1. Controlador → `JOIN` (su canal, MID 1 para el equipo, parámetros
   expiry 5 s, NAK holdoff 2, modulus 50, max wait 20).
2. Equipo → `JOIN_ACCEPT`, y enseguida su propio `JOIN` hacia el controlador.
3. Controlador → `JOIN_ACCEPT`. Ambos se envían un `ACK` del número de
   secuencia inicial del otro.
4. Controlador → `CONNECT` DMP; equipo → `CONNECT_ACCEPT`. Y al revés.
5. Cada ~1,4 s, un wrapper vacío con MAK = 1 pide un `ACK`. Si el equipo no
   oye nada en 5 s, cierra la sesión.

Los bloques de cliente del controlador llevan como MID el que asignó al equipo
en su `JOIN`; los eventos del equipo van a MID `0xffff`.

## Propiedades (DMP)

Direcciones de 4 bytes. Las cadenas llevan delante un u16 con su longitud
total, contándose a sí mismo.

| Dirección | Qué es | Valor |
|---|---|---|
| `0x01000000`, `0x01000012` | modelo | `"AXT600"` |
| `0x01000002` | número de serie | `"VT000000000"` |
| `0x01000004` | firmware | 4 × u16: `2, 1, 41, 0` |
| `0x0100002b` | tiempo encendido | `"0:15:47"` |
| `0x01010100` | MAC | `00 0e dd …` (6 bytes) |
| `0x01010102` | IP | `c0 a8 01 03` |
| `0x01010103` | máscara | `ff ff 00 00` |
| `0x01070220` | pasos disponibles | `";25;200;1000"` |
| `0x01070221` | resoluciones disponibles | `";200;25;1000"` |
| `0x01070200` | cómo se reparten los datos | `0`: lineal |
| `0x01070201`, `0x01070202` | frecuencia base y paso de los datos | u32 kHz: 470 000 y 25 (la rejilla de los datos) |
| `0x01070210` | valores por frecuencia | `1` |
| `0x01000024` | temperatura | i8, °C |
| `0x01000026`, `0x01000028` | ventiladores, sobretemperatura | u8: `1` = aviso |
| `0x01070405` | alimentación DC de antenas | u8: `1` = encendida |
| `0x01070406`, `0x01070407` | fallo DC en la antena A, B | u8: `1` = fallo |

### Escaneo

| Dirección | | |
|---|---|---|
| `0x01070100` | inicio, kHz | u32 |
| `0x01070101` | fin, kHz | u32 |
| `0x01070102` | paso, kHz | u32: 25, 200 o 1000 |
| `0x01070108` | resolución, kHz | u32; Wireless Workbench pone el mismo valor que el paso |
| `0x01070109` | repetir | i8: `-1` (`0xff`) sin fin, como Wireless Workbench; `1` una pasada |
| `0x0107010a` | peak hold del escaneo | bool |
| `0x0107010f` | **id de escaneo** | u8, se lee antes de empezar (0–15; `0` en la unidad probada) |
| `0x01070103` | **empezar** | escribir el id de escaneo |
| `0x0107010e` | **liberar el id** (para el escaneo) | escribir el id de escaneo |
| `0x01070110 + id` | progreso de ese escaneo | evento, 0–100 % en pasos de 5 |
| `0x01070120 + id` | estado final de ese escaneo | 0 sin terminar, 1 terminado, 2 abortado |
| `0x01070131` | estado del escáner | evento: 0 libre, 1 escaneando |
| `0x01070132` | quién escanea | CID (16 bytes) del controlador que tiene el escáner |
| `0x01070134` | id del escaneo activo | u8, 255 si ninguno |
| `0x0107013a`, `0x0107013b` | barrido actual y su antena | eventos: id del barrido (u32); antena `0` = A, `1` = B |
| `0x1fffffff` | suscripción a los datos del escaneo | |
| `0x10000000 + i` | datos | evento de rango: int16 big-endian, décimas de dBm. El primer punto está en **470 MHz + i × 25 kHz**; los siguientes, a un paso de escaneo |

El equipo no responde a un `SET`. Wireless Workbench añade detrás un `GET` de la
dirección 0 (de 1 byte), que el equipo contesta con `GET_FAIL`: esa respuesta
indica que los `SET` anteriores ya se han procesado. El plugin hace lo mismo.

### Cómo llega una pasada

- Ocho módulos de escaneo trabajan en paralelo, cada uno en su bloque de
  frecuencias, y mandan paquetes de hasta 51 puntos.
- **Cada punto llega dos veces**: en la primera mitad de la pasada, y otra vez
  en la segunda mitad. El segundo valor nunca es menor que el primero (en la
  captura, igual 8578 veces y mayor 8304 veces, menor ninguna). Es decir, la
  segunda vuelta trae el máximo de las dos antenas. El plugin se queda con el
  último valor de cada punto y no puede separar las antenas A y B.
- La pasada termina cuando el progreso llega a 100 %. Después empieza otra.
- 470–952 MHz a 25 kHz tardó **62 s** (el datasheet dice 64 s); 470–616 MHz a
  200 kHz, **unos 7 s** por pasada.
- Los módulos empiezan en frecuencias fijas: 470, 518, 578, 638, 698, 740, 790
  y 925 MHz. Por eso el índice de un bloque se cuenta en la rejilla de 25 kHz
  de toda la banda (1920 = 518 MHz) aunque el paso sea otro, y dentro del
  bloque los puntos van a un paso de escaneo.

## Probado con el equipo (17-10-2026, firmware 2.1.41)

Con `npm run probe`:

- El equipo acepta la sesión del plugin: JOIN, CONNECT DMP, lectura del modelo
  y el firmware. Recién encendido tarda en aceptar sesiones aunque ya se
  anuncie; el plugin reintenta.
- Acepta el rango y el paso de 200 kHz, y escanea. Las pasadas terminan al
  100 % y se repiten.
- Con Wireless Workbench abierto, rechaza los ajustes del escaneo con DMP
  *reason 5*: hay que cerrarlo. El plugin para un escaneo en marcha antes de
  escribir y lo explica si aun así se rechazan.
- 470–616 MHz y 500–600 MHz a 200 kHz: pasadas completas, sin huecos, de unos
  7 s. El índice de cada bloque se cuenta en la rejilla de 25 kHz desde
  470 MHz también cuando el escaneo empieza en otra frecuencia.
- Dos sesiones seguidas funcionan.
- **En SoundBase Desktop (v0.1.5): la traza en vivo funciona.**
- **Wi-Fi y cable en la misma subred.** Con el Wi-Fi del Mac también en
  192.168.1.x, macOS mandaba los paquetes hacia el equipo por el Wi-Fi y el
  equipo no los recibía, aunque sus anuncios sí llegaban por el cable. Enlazar
  el socket a la dirección del cable **no basta en macOS**: lo intentamos y
  los paquetes siguieron saliendo por el Wi-Fi. Solución: una subred propia
  para el equipo (por ejemplo 192.168.10.x), apagar el Wi-Fi, o una ruta
  (`sudo route -n add -host <IP> -interface <en…>`). El plugin lo detecta y lo
  explica en el error.

## Documentación técnica del fabricante (diciembre de 2026)

La descripción de dispositivo del AXT600 (interfaz 48), facilitada por un
ingeniero de Shure, confirma el mapa de arriba y corrige tres nombres: lo que
llamábamos *flags* es la repetición del escaneo, *parar* es liberar el id de
escaneo, y `0x0107010f` es el id con el que se escanea. Con eso:

- **El plugin escanea con el id que ofrece la unidad**, y lo usa para empezar,
  para el progreso y para liberar. Antes usaba siempre el 0: si otro
  controlador (o una sesión anterior) tenía el 0, la unidad rechazaba el inicio
  con *reason 5*. *Pendiente de validar con el equipo.*
- **Ante un rechazo, el plugin lee quién tiene el escáner** (`0x01070132`) y lo
  nombra si lo oye anunciarse (por ejemplo, Wireless Workbench y su IP). Nunca
  para el escaneo de otro controlador. *Pendiente de validar.*
- **Avisos de salud en SoundBase**: sobretemperatura, ventiladores y fallo DC
  en cada puerto de antena, leídos cada 15 s. Solo lectura. *Pendiente de
  validar.*
- **El mismo esquema de id de escaneo** (leer el id, empezar con él, liberarlo)
  aparece en la documentación de los receptores Axient Digital, ULX-D, MCR y
  del AD600, así que es la forma prevista de escanear y no una peculiaridad.
- **Una sola lectura por frecuencia** en los datos: no hay curvas por antena
  en los datos (el AD600 sí las tiene). Las dos lecturas de cada punto son
  dos barridos, A y B, que la unidad anuncia con `0x0107013b`.
- **Peak hold del propio equipo** (`0x0107010a`, en el panel *Manual > Scan >
  Peak Hold*): si está activado, los niveles pueden quedarse en su máximo en
  vez de seguir la señal. El plugin lo lee y lo avisa como información; no lo
  cambia. *Pendiente de validar qué hace exactamente.*
- **No hay escucha en el AXT600.** Las propiedades de auriculares existen pero
  son privadas y sin acceso; la escucha con antena, frecuencia, RSSI,
  modulación detectada y enlace de audio es del AD600.

Para validar, sin Wireless Workbench abierto:

```sh
npm run inventory -- <IP>   # lee todo lo legible; no escribe nada
npm run antennas -- <IP>    # peak hold y eventos de antena; restaura peak hold
npm run probe -- <IP>       # escaneo normal; ahora muestra el id de escaneo
```

## Datos de la guía del usuario

- Pasos de 25, 200 y 1000 kHz. Suelo de ruido: −110 dBm a 25 kHz, −100 dBm a
  200 kHz, −90 dBm a 1 MHz.
- Tiempo por cada 60 MHz: 48 s a 25 kHz, 7 s a 200 kHz, 1 s a 1 MHz. Todo el
  rango: 64 s a 25 kHz. La velocidad la marca el paso; el plugin no puede
  hacerla mayor. Para ir más rápido: paso de 1 MHz o un rango más estrecho.
- Ocho módulos de escaneo en paralelo.
- Entradas de antena: máximo −20 dBm; alimentación 12 V DC, 150 mA (máx.
  300 mA). LED rojo intermitente = fallo de alimentación.

## Lo que falta confirmar

1. **Los pasos de 25 kHz y 1 MHz**, y los tiempos reales de cada uno.
2. **Si hace falta anunciarse por SLP.** El plugin lo hace, como Wireless
   Workbench. No está claro si el equipo lo exige.
3. ~~**865–925 MHz no llegó nunca**~~ Resuelto: según la guía del usuario el
   AXT600 sintoniza 470–865 y 925–952 MHz. El plugin rellena ese tramo con el
   suelo de ruido y el aviso lo dice así.
4. **Qué antena es cuál.** Con `npm run antennas`: si con el peak hold
   apagado el segundo barrido sale a veces por debajo del primero, el segundo
   es la antena B sola, y el plugin puede dar una curva por antena.
5. **Si una resolución (`0x01070108`) distinta del paso cambia el tiempo de
   pasada** (`npm run probe -- <IP> --rbw 1000`).

## Volver a capturar

Si algo de lo anterior cambia con otro firmware, con Wireshark en la interfaz
de cable:

1. Captura sin filtro mientras abres Wireless Workbench y aparece el equipo.
2. Captura un escaneo con ajustes que anotes. Antes de guardar, filtra con
   `ip.addr == <IP del AXT600>` y usa *Exportar paquetes especificados → Solo
   los mostrados*.

`__tests__/fixtures/wwb-axt600.json` guarda los paquetes de referencia de la
captura original.

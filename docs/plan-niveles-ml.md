# Wave GD: niveles generados por la música con ML

25 de noviembre de 2026

## Objetivo

Que las estructuras del nivel salgan de la música como si las hubiera armado una persona escuchando el tema, con un modelo entrenado (opción C) y tiempos exactos gracias a una ventana de anticipación.

Hoy no convence cómo se arman según la música, y cuentan todos estos problemas:

- Las vueltas no siempre caen donde suena algo.
- El drop no se anticipa: el juego se entera cuando ya sonó.
- Todos los temas se sienten parecidos y el resultado es repetitivo.
- No se parece a un nivel hecho a mano.

Fuentes de música a soportar: **Spotify** (app de escritorio) y **YouTube** (navegador).

## Cómo funciona hoy

La música le llega al generador de niveles sólo como 4 o 5 números; todo lo demás es azar dentro de reglas.

1. **Captura en vivo:** la extensión graba lo que suena por los parlantes con `pw-record` o `parec` (`src/audio.js`).
2. **Análisis con reglas:** con FFT y curvas de golpes saca BPM, energía, densidad de golpes, posición en el compás y la parte de la canción (breakdown, build-up, drop o normal).
3. **Generación:** el juego (`media/main.js`) elige de una tabla fija de patrones de zigzag (`half`, `beat`, `tresillo`, `drop`, `sixteenth`…), un ancho de canal y un estilo (paredes, rombos, sierras), un compás a la vez y unos 1,5 pantallas adelante.

Límite de fondo: como escucha lo que ya está sonando, el juego no puede saber qué viene. Un drop se detecta cuando ya empezó, y las estructuras de ese momento ya estaban armadas.

## Fase 1: ventana de anticipación

El audio de Spotify y YouTube se desvía a una salida virtual. El juego lo analiza al instante y lo reenvía a los parlantes con unos 3 segundos de retraso: ese es el índice adelantado.

```mermaid
flowchart LR
    A["Spotify / YouTube<br/>reproduce normal"] --> B["Salida virtual<br/>no la escuchás"]
    B --> C["Análisis + modelo<br/>lee el audio en t"]
    B --> D["Retraso de 3 s<br/>buffer en memoria"]
    C --> E["Juego<br/>nivel 3 s antes"]
    D --> F["Parlantes<br/>escuchás t − 3 s"]
    E -. en sincronía .- F
```

Como vos sólo escuchás la copia demorada, no notás el retraso, y el juego conoce 3 segundos de futuro. Esto mejora el juego aunque nunca lleguemos al modelo: con las reglas actuales ya se puede preparar el build-up sabiendo cuándo cae el drop.

**Cómo se arma en Linux (PipeWire):**

1. Crear una salida virtual `wave-gd` (`pactl load-module module-null-sink`).
2. Mover a esa salida sólo los programas de música: Spotify y el navegador (`pactl move-sink-input`). Lo demás sigue sonando normal.
3. Capturar el monitor de `wave-gd`, como hoy pero de otra fuente.
4. Reproducir el audio capturado en la salida real después de un buffer de N segundos (`pw-play` o `pacat`).
5. Al cerrar el juego, devolver los programas a la salida real y borrar la virtual, aunque el juego se cierre mal.

**Costos conocidos:**

- Pausa, volumen y saltar tema responden con N segundos de retraso.
- En YouTube la imagen del video queda adelantada al sonido N segundos.
- Mientras se juega hay que apagar el retraso para lo que no sea música, como llamadas o notificaciones.

**A decidir:** cuánto es N. Con más segundos el modelo ve más, pero los controles responden peor. Propuesta inicial: 3 segundos, configurable.

## Fase 2: partitura intermedia

El modelo no dibuja geometría: escribe una partitura por semicorchea, y el motor actual la convierte en paredes, rombos y sierras.

Separarlo así tiene tres ventajas:

- Se puede aprender de mapas de otros juegos, que no tienen nuestras piezas pero sí deciden lo mismo: dónde pasa algo y cuánto se intensifica.
- Las reglas actuales quedan como validador: el modelo propone y las reglas garantizan que el nivel sea pasable, así que nunca puede salir uno imposible.
- Se puede probar el motor escribiendo partituras a mano, antes de tener modelo.

**Primer borrador de la partitura** (un registro por semicorchea):

| Campo | Valores | Qué controla |
| --- | --- | --- |
| Vuelta | sí / no | Si el camino cambia de dirección en ese golpe |
| Canal | 0 a 1 | Qué tan ancho es el hueco (1 = el más amplio) |
| Estructura | paredes, rombos, mezcla | Qué se arma arriba y abajo |
| Peligro | 0 a 1 | Cuántas sierras aparecen |
| Intensidad | 0 a 1 | Velocidad, mini y relleno de las paredes |
| Corte | sí / no | Empieza una parte nueva: cambio de estilo o portal |

**Trabajo de esta fase:**

1. Cerrar los campos de la partitura.
2. Hacer que el motor dibuje desde una partitura en vez de desde la tabla de patrones.
3. Escribir la partitura de 2 o 3 temas a mano y jugarlos, para confirmar que con una buena partitura sale un buen nivel.
4. Pasar las reglas actuales a un generador de partituras, que queda como versión de base para comparar contra el modelo.

## Fase 3: datos y modelo

Lo difícil no es el modelo sino de dónde aprende. La propuesta es combinar mapas de osu! o Beat Saber para aprender el ritmo con tus elecciones para ajustar el estilo.

| Fuente | A favor | En contra |
| --- | --- | --- |
| Mapas de osu! o Beat Saber | Decenas de miles, públicos, alineados al milisegundo con su canción y hechos a mano | No son geometría de GD; hay que traducir sus eventos a la partitura |
| Niveles de GD | Es justo el estilo buscado | Hay que sacarlos de los servidores de GD y las canciones de Newgrounds; términos de uso y licencias dudosos; traducir sus objetos cuesta mucho |
| Tus propias elecciones | Es exactamente tu gusto | Pocos datos y lleva tiempo generarlos |

**Entrenamiento:** aparte, en Python. Entrada: espectrograma del audio, con algunos segundos de contexto hacia adelante gracias a la ventana de la fase 1. Salida: la partitura, semicorchea por semicorchea.

**Dentro de la extensión:** el modelo se exporta a ONNX y corre en Node, sin Python. Tiene que ser chico (pocos MB), andar en CPU y no trabar el juego. Los 3 segundos de anticipación le dan margen: no necesita responder en milisegundos.

**Pasos:**

1. Elegir la fuente de datos y revisar sus licencias.
2. Escribir el traductor de esos mapas a la partitura.
3. Entrenar un primer modelo chico y compararlo contra las reglas actuales.
4. Ajustar con tus elecciones.

## Cómo medimos si mejoró

Una versión nueva gana si pasa las dos pruebas automáticas y vos la elegís en la mayoría de las comparaciones a ciegas.

| Prueba | Cómo se mide | Meta |
| --- | --- | --- |
| Sincronía | Porcentaje de vueltas que caen sobre un golpe real del audio | Más que la versión con reglas |
| Jugabilidad | El piloto automático recorre el nivel completo | 100% de los temas sin chocar |
| Tu oído | El mismo tema con la versión vieja y la nueva, sin saber cuál es cuál, y elegís la que te gusta más | 20 a 30 comparaciones, gana la nueva en la mayoría |

Para que las comparaciones sean justas, conviene armar un set fijo de 10 a 15 temas variados (lentos, rápidos, con y sin drop) y usarlo siempre.

## Riesgos y preguntas abiertas

El mayor riesgo es invertir en el modelo antes de confirmar que una buena partitura da un buen nivel; por eso la fase 2 va antes.

**Riesgos:**

- El ruteo de audio puede fallar o quedar mal si el juego se cierra de golpe, y te quedarías sin sonido en Spotify o YouTube.
- Los mapas de osu! o Beat Saber pueden marcar un ritmo que no se siente bien como zigzag de wave.
- El modelo puede quedar grande o lento para correr dentro de VS Code.
- Las licencias de los datos pueden impedir distribuir el modelo entrenado.

**Preguntas abiertas:**

- [ ] ¿Cuántos segundos de anticipación (N) son cómodos al usar Spotify y YouTube?
- [ ] ¿Qué fuente de datos usamos primero: osu!, Beat Saber o ambas?
- [ ] ¿La extensión va a ser sólo para vos o se va a publicar? Cambia qué datos se pueden usar.
- [ ] ¿También hay que soportar macOS o Windows? El ruteo de audio de la fase 1 es distinto en cada sistema.

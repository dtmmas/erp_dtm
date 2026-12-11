# DTMPos

Sistema POS e inventario con frontend en React + Vite y backend en Node.js + Express + MySQL.

## Stack

- Frontend: React, TypeScript, Vite, Zustand, React Router
- Backend: Node.js, Express, MySQL, JWT
- Extras: subida de documentos, control de caja, POS standalone, reportes e inventario por almacen

## Estructura

```text
DTMPos/
|-- client/   # Aplicacion web
|-- server/   # API y logica de negocio
|-- db/       # Script base de esquema MySQL
```

## Requisitos

- Node.js 20 LTS recomendado
- MySQL 8 o compatible
- npm

Archivos de apoyo incluidos:

- `.nvmrc` para fijar la version sugerida de Node
- `.editorconfig` para formato consistente entre editores
- `.gitattributes` para evitar falsos cambios por finales de linea

## Instalacion

### 1. Clonar el repositorio

```bash
git clone https://github.com/dtmmas/tiendadtmpos.git
cd tiendadtmpos
```

### 2. Instalar dependencias

```bash
nvm use

cd client
npm install
cd ../server
npm install
```

Si no usas `nvm`, instala manualmente Node 20 LTS.

### 3. Crear base de datos

Usa el archivo `db/schema.sql` para crear la base de datos inicial.

### 4. Configurar variables de entorno

Copia `server/.env.example` a `server/.env` y ajusta los valores:

```env
PORT=4000
JWT_SECRET=supersecretjwt
DB_HOST=localhost
DB_PORT=3306
DB_USER=root
DB_PASSWORD=your_mysql_password
DB_NAME=dtmpos
```

## Ejecucion

### Backend

```bash
cd server
npm run dev
```

### Frontend

```bash
cd client
npm run dev
```

## Produccion

- Frontend compilado en `client/dist`
- Backend Node.js servido por PM2 en `server/server.js`
- Nginx recomendado para exponer `client/dist` y hacer proxy de `/api` y `/uploads`
- `client/src/api.ts` ya usa `baseURL: '/api'`, por lo que el despliegue productivo debe mantener frontend y API bajo el mismo dominio

### Variables de entorno del servidor

Archivo base: `server/.env.example`

Variables importantes:

```env
NODE_ENV=production
HOST=0.0.0.0
PORT=4003
TRUST_PROXY=1
CORS_ORIGIN=https://tu-dominio.com,https://www.tu-dominio.com
JWT_SECRET=cambia_esto
DB_HOST=127.0.0.1
DB_PORT=3306
DB_USER=tu_usuario
DB_PASSWORD=tu_password
DB_NAME=dtmpos
```

### Build local de produccion

```bash
cd client
npm install
npm run build

cd ../server
npm install
npm run start
```

## Despliegue Hostinger VPS

Archivos incluidos:

- `deploy/hostinger/nginx.conf.example`
- `deploy/hostinger/server.env.example`
 - `deploy/hostinger/update-vps.sh`
- `server/ecosystem.config.cjs`

### 1. Preparar VPS

Instala dependencias base:

```bash
sudo apt update
sudo apt install -y nginx mysql-server
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
sudo npm install -g pm2
```

### 2. Clonar proyecto

```bash
cd /var/www
sudo git clone https://github.com/dtmmas/tiendadtmpos.git tiendadtmpos
sudo chown -R $USER:$USER /var/www/tiendadtmpos
cd /var/www/tiendadtmpos
```

### 3. Instalar dependencias y compilar frontend

```bash
cd /var/www/tiendadtmpos/client
npm install
npm run build

cd /var/www/tiendadtmpos/server
npm install
```

### 4. Configurar backend

```bash
cd /var/www/tiendadtmpos/server
cp .env.example .env
```

Edita `server/.env` con tus credenciales reales de MySQL y tu dominio final.

### 5. Base de datos

- Para un VPS nuevo o una base vacia, usa el bootstrap completo.
- Este comando aplica `db/schema.sql`, normaliza columnas runtime, crea permisos/RBAC y genera el admin inicial.
- `bootstrap:prod` ya no siembra catálogos de negocio: `unidades`, `marcas`, `proveedores`, `departamentos`, `estanterías` ni `almacenes`.

```bash
cd /var/www/tiendadtmpos/server
npm run bootstrap:prod
```

- Credenciales iniciales por defecto:
  - Email: `admin@local`
  - Password: `admin123`
- El usuario admin inicial queda sin `warehouse_id` asignado.
- Después del bootstrap debes crear manualmente los catálogos y al menos un almacén antes de usar POS, inventario, compras o traslados.
- Puedes cambiarlas antes de ejecutar el bootstrap ajustando `DEFAULT_ADMIN_EMAIL` y `DEFAULT_ADMIN_PASSWORD` en `server/.env`.
- `npm run migrate` queda como migracion incremental, no como inicializacion completa.

### 6. Levantar API con PM2

```bash
cd /var/www/tiendadtmpos
pm2 start server/ecosystem.config.cjs
pm2 save
pm2 startup
```

Prueba la API:

```bash
curl http://127.0.0.1:4003/api/health
```

### 7. Configurar Nginx

1. Copia `deploy/hostinger/nginx.conf.example`
2. Reemplaza `your-domain.com` por tu dominio
3. Ajusta `root /var/www/tiendadtmpos/client/dist;`

Ejemplo:

```bash
sudo nano /etc/nginx/sites-available/tiendadtmpos
sudo ln -s /etc/nginx/sites-available/tiendadtmpos /etc/nginx/sites-enabled/tiendadtmpos
sudo nginx -t
sudo systemctl reload nginx
```

### 8. SSL con Let's Encrypt

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d tu-dominio.com -d www.tu-dominio.com
```

### 9. Actualizar proyecto en produccion

**VPS compartido (produccion actual de este repo): solo Yatir.**

- Carpeta: `/var/www/yatir`
- PM2: `yatir-api`
- Health: `http://127.0.0.1:4103/api/health`
- Desde Windows (usuario `agenteia`, clave `~/.ssh/agente_vps`):

```powershell
powershell -ExecutionPolicy Bypass -File .\deploy\hostinger\update-yatir-remote.ps1
```

No actualices desde este repositorio `farmesperanza`, `farmangelitos`, `tiendadtmpos` ni otras carpetas del mismo servidor; usan otros codigos o clientes.

Instalacion generica (referencia / otro host):

```bash
cd /var/www/tiendadtmpos
git pull origin main

cd client
npm install
npm run build

cd ../server
npm install
pm2 restart tiendadtmpos-api
```

Tambien puedes usar el script incluido:

```bash
cd /var/www/tiendadtmpos
bash deploy/hostinger/update-vps.sh
```

### 10. Directorios persistentes

- `server/uploads` debe conservarse entre actualizaciones
- `server/.env` no debe subirse al repositorio
- Si automatizas deploy, respalda `server/uploads` antes de cambios mayores

## Scripts utiles

### Client

```bash
npm run dev
npm run build
npm run preview
```

### Server

```bash
npm run dev
npm run bootstrap:prod
npm run migrate
npm run seed
npm run seed:shelves
```

## Desarrollo Diario

Flujo recomendado:

```bash
nvm use

cd client
npm install
npm run dev

cd ../server
npm install
npm run dev
```

Notas:

- El frontend corre con Vite en `5173`
- El backend corre por defecto en `4003` cuando usas `server/.env`
- Si Git marca cambios sin contenido real en Windows, verifica que ya tengas actualizados `.gitattributes` y `.editorconfig`

## Funcionalidades principales

- Dashboard y modulos administrativos
- Gestion de productos, marcas, categorias, departamentos y almacenes
- Compras y ventas
- POS en ventana independiente
- Ventas en espera
- Control de caja con aperturas, movimientos y cierres
- Reportes de inventario y credito
- Control de stock por almacen
- Soporte para productos generales, medicinales, IMEI y serial

## Notas

- El backend usa MySQL de forma obligatoria.
- `node_modules`, builds, `.env` y archivos de subida quedan ignorados por Git.
- Si publicas este proyecto, revisa siempre que `server/.env` no se suba al repositorio.

## Repositorio

- GitHub: [https://github.com/dtmmas/tiendadtmpos](https://github.com/dtmmas/tiendadtmpos)
- Tutorial VPS paso a paso: [HOSTINGER_VPS_TUTORIAL.md](file:///c:/Users/HP/Desktop/PRoyectos%20generados%20con%20ia/proyecto%20trae%202/TiendaDTM_2026/HOSTINGER_VPS_TUTORIAL.md)

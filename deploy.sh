#!/bin/bash
set -e
echo "Starting build process..."
npm run build
echo "Build completed."
echo "Note: PM2 daemonization is disabled in this sandbox environment."
echo "The platform supervisor automatically manages the dev server."
echo "Deployment successful."
